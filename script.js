/* ==========================================================================
   Confraternização Grupo Meirelles 2026 — lógica do frontend
   --------------------------------------------------------------------------
   Fluxo:  Início → (câmera/galeria) → Revisão → Envio → Resultado
   Envio:  cada foto é redimensionada no navegador (JPEG), convertida para
           base64 e enviada individualmente ao Web App do Google Apps Script,
           que grava o arquivo na pasta privada do Google Drive.
           Vídeos não são convertidos: são enviados em partes (CHUNK_BYTES) ao
           mesmo Web App, que repassa cada parte a um upload retomável do
           Google Drive. Veja apps-script/Code.gs.
   Nenhuma credencial do Google fica aqui: a URL do Web App só permite
   ENVIAR fotos — não lista, não baixa e não exclui nada.
   ========================================================================== */

(function () {
  'use strict';

  /* ------------------------------------------------------------------------
     CONFIGURAÇÃO — edite apenas este bloco
     ------------------------------------------------------------------------ */
  const CONFIG = {
    // URL do Web App do Apps Script (Implantar → Nova implantação → App da Web).
    // Termina em "/exec". Veja o README.md, seção "Conectar o frontend".
    UPLOAD_URL: 'https://script.google.com/macros/s/AKfycbw5mvgG-E_3saHIK1dnYbbJ0BiP2GiegAi-CVbRbeivCO9AZJR3yGHySbTrsIvyn8UiuQ/exec',

    MAX_FILES_PER_BATCH: 30,           // limite de fotos por envio (protege a memória do celular)
    MAX_DIMENSION: 2560,               // maior lado da foto após o redimensionamento (px)
    JPEG_QUALITY: 0.86,                // qualidade do JPEG gerado (0–1)
    MAX_ORIGINAL_BYTES: 15 * 1024 * 1024, // limite p/ fotos que o navegador não consegue converter (ex.: HEIC no Android/PC)
    MAX_VIDEO_BYTES: 500 * 1024 * 1024, // maior vídeo aceito (deve bater com o Apps Script)
    CHUNK_BYTES: 4 * 1024 * 1024,      // tamanho de cada parte do vídeo (múltiplo de 256 KB)
    CONCURRENCY: 2,                    // arquivos enviados em paralelo
    MAX_ATTEMPTS: 4,                   // tentativas por foto antes de marcar como falha
    REQUEST_TIMEOUT_MS: 90 * 1000,     // tempo máximo de cada requisição
  };

  // Permite sobrescrever a configuração sem editar este arquivo (usado nos testes).
  if (window.CONFRA_CONFIG && typeof window.CONFRA_CONFIG === 'object') {
    Object.assign(CONFIG, window.CONFRA_CONFIG);
  }

  /* ------------------------------------------------------------------------
     ESTADO
     ------------------------------------------------------------------------ */
  const state = {
    items: [],       // { id, file, previewUrl, status, error, el, miniEl }
    seq: 0,
    sending: false,
    wakeLock: null,
  };

  // Códigos de erro do backend que não adianta repetir.
  const FATAL_ERRORS = ['invalid_type', 'too_large', 'invalid_image', 'closed', 'bad_request', 'not_configured', 'bad_session', 'session_expired', 'upload_failed'];

  /* ------------------------------------------------------------------------
     ELEMENTOS
     ------------------------------------------------------------------------ */
  const $ = (sel) => document.querySelector(sel);
  const el = {
    screens: document.querySelectorAll('[data-screen]'),
    sheet: $('#sheet'),
    inputCamera: $('#input-camera'),
    inputVideo: $('#input-video'),
    inputGallery: $('#input-gallery'),
    thumbs: $('#thumbs'),
    reviewCount: $('#review-count'),
    guestName: $('#guest-name'),
    btnSend: $('#btn-send'),
    btnSendLabel: $('#btn-send-label'),
    progress: $('#progress'),
    progressBar: $('#progress-bar'),
    progressValue: $('#progress-value'),
    sendingTitle: $('#sending-title'),
    sendingText: $('#sending-text'),
    miniList: $('#mini-list'),
    doneBadge: $('#done-badge'),
    doneTitle: $('#done-title'),
    doneText: $('#done-text'),
    doneActions: document.querySelector('.done__actions'),
    btnRetry: $('#btn-retry'),
    btnRetryLabel: $('#btn-retry-label'),
    toast: $('#toast'),
  };

  const RING_LENGTH = 2 * Math.PI * 52;

  /* ------------------------------------------------------------------------
     NAVEGAÇÃO ENTRE TELAS
     ------------------------------------------------------------------------ */
  function showScreen(name) {
    el.screens.forEach((screen) => {
      const active = screen.dataset.screen === name;
      screen.hidden = !active;
      screen.classList.toggle('is-active', active);
      screen.classList.remove('is-entering');
      if (active) {
        void screen.offsetWidth; // reinicia a animação de entrada
        screen.classList.add('is-entering');
      }
    });
    window.scrollTo(0, 0);
  }

  function currentScreen() {
    const active = document.querySelector('[data-screen].is-active');
    return active ? active.dataset.screen : 'home';
  }

  /* ------------------------------------------------------------------------
     BOTTOM SHEET (câmera x galeria)
     ------------------------------------------------------------------------ */
  function openSheet() {
    el.sheet.classList.add('is-open');
    el.sheet.setAttribute('aria-hidden', 'false');
    document.body.classList.add('is-locked');
  }

  function closeSheet() {
    el.sheet.classList.remove('is-open');
    el.sheet.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('is-locked');
  }

  /* ------------------------------------------------------------------------
     SELEÇÃO DE ARQUIVOS
     ------------------------------------------------------------------------ */
  function isImage(file) {
    return (file.type && file.type.indexOf('image/') === 0) ||
      /\.(jpe?g|png|webp|heic|heif|gif)$/i.test(file.name || '');
  }

  function isVideo(file) {
    return (file.type && file.type.indexOf('video/') === 0) ||
      /\.(mp4|mov|m4v|3gp|webm|mkv|avi)$/i.test(file.name || '');
  }

  // "foto", "vídeo" ou "arquivo", conforme o que está na lista.
  function noun(items, count) {
    const videos = items.filter((it) => it.isVideo).length;
    const kind = videos === 0 ? 'photo' : (videos === items.length ? 'video' : 'mixed');
    const one = { photo: 'foto', video: 'vídeo', mixed: 'arquivo' }[kind];
    const many = { photo: 'fotos', video: 'vídeos', mixed: 'arquivos' }[kind];
    return count === 1 ? one : many;
  }

  // "selecionada" x "selecionado" etc. (foto é feminino, vídeo/arquivo masculino).
  function genderEnd(items) {
    return items.length && items.every((it) => !it.isVideo) ? 'a' : 'o';
  }

  function formatMB(bytes) { return Math.round(bytes / (1024 * 1024)) + ' MB'; }

  function onFilesChosen(event) {
    const input = event.target;
    const files = Array.from(input.files || []);
    input.value = ''; // permite escolher o mesmo arquivo novamente
    closeSheet();
    if (files.length) addFiles(files);
  }

  function addFiles(files) {
    let skippedType = 0;
    let skippedLimit = 0;
    let skippedSize = 0;
    let added = 0;

    files.forEach((file) => {
      const video = isVideo(file);
      if (!video && !isImage(file)) { skippedType++; return; }
      if (video && file.size > CONFIG.MAX_VIDEO_BYTES) { skippedSize++; return; }
      const duplicate = state.items.some((it) =>
        it.file.name === file.name && it.file.size === file.size && it.file.lastModified === file.lastModified);
      if (duplicate) return;
      if (state.items.length >= CONFIG.MAX_FILES_PER_BATCH) { skippedLimit++; return; }

      const item = {
        id: ++state.seq,
        file,
        isVideo: video,
        fraction: 0,
        previewUrl: URL.createObjectURL(file),
        status: 'pending',
        error: null,
        el: null,
        miniEl: null,
      };
      state.items.push(item);
      el.thumbs.insertBefore(createThumb(item), addTile());
      added++;
    });

    if (skippedType) toast(`${plural(skippedType, 'arquivo ignorado', 'arquivos ignorados')}: apenas fotos e vídeos são aceitos.`, true);
    if (skippedSize) toast(`${plural(skippedSize, 'vídeo ignorado', 'vídeos ignorados')}: o limite é de ${formatMB(CONFIG.MAX_VIDEO_BYTES)} por vídeo.`, true);
    if (skippedLimit) toast(`Limite de ${CONFIG.MAX_FILES_PER_BATCH} arquivos por envio. Envie os demais em seguida.`, true);

    if (state.items.length) {
      updateReviewUI();
      if (currentScreen() !== 'review') showScreen('review');
    }
    return added;
  }

  /* ------------------------------------------------------------------------
     TELA DE REVISÃO
     ------------------------------------------------------------------------ */
  let addTileEl = null;

  // Bloco "+ Adicionar", sempre o último da grade.
  function addTile() {
    if (addTileEl && addTileEl.isConnected) return addTileEl;
    addTileEl = document.createElement('li');
    addTileEl.className = 'thumb thumb--add';
    addTileEl.innerHTML =
      '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>' +
      '<span>Adicionar</span>' +
      '<button type="button" data-action="open-picker" aria-label="Adicionar mais fotos ou vídeos"></button>';
    el.thumbs.appendChild(addTileEl);
    return addTileEl;
  }

  function createThumb(item) {
    const li = document.createElement('li');
    li.className = 'thumb';
    li.dataset.id = item.id;

    const img = createPreview(item, () => {
      // Ex.: HEIC ou vídeo que o navegador não exibe. O arquivo ainda pode ser enviado.
      img.remove();
      const fb = document.createElement('span');
      fb.className = 'thumb__fallback';
      fb.textContent = item.file.name || (item.isVideo ? 'Vídeo' : 'Foto');
      li.prepend(fb);
    });
    if (item.isVideo) {
      li.classList.add('thumb--video');
      const badge = document.createElement('span');
      badge.className = 'thumb__badge';
      badge.setAttribute('aria-hidden', 'true');
      badge.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l10.5-6.5z"/></svg><span></span>';
      li.appendChild(badge);
      img.addEventListener('loadedmetadata', () => {
        const d = img.duration;
        if (isFinite(d) && d > 0) badge.lastChild.textContent = formatDuration(d);
      });
    }

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'thumb__remove';
    remove.setAttribute('aria-label', item.isVideo ? 'Remover este vídeo' : 'Remover esta foto');
    remove.dataset.action = 'remove';
    remove.dataset.id = item.id;
    remove.innerHTML = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

    li.append(img, remove);
    item.el = li;
    return li;
  }

  // Miniatura: <img> para fotos, <video> (primeiro quadro) para vídeos.
  function createPreview(item, onError) {
    let media;
    if (item.isVideo) {
      media = document.createElement('video');
      media.muted = true;
      media.playsInline = true;
      media.setAttribute('playsinline', '');
      media.setAttribute('muted', '');
      media.preload = 'metadata';
      media.src = item.previewUrl + '#t=0.1'; // faz o Safari exibir o primeiro quadro
    } else {
      media = document.createElement('img');
      media.alt = '';
      media.decoding = 'async';
      media.loading = 'lazy';
      media.src = item.previewUrl;
    }
    media.addEventListener('error', onError);
    return media;
  }

  function formatDuration(seconds) {
    const s = Math.round(seconds);
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  function removeItem(id) {
    const index = state.items.findIndex((it) => it.id === id);
    if (index === -1) return;
    const [item] = state.items.splice(index, 1);
    const li = item.el;
    li.classList.add('is-removing');
    li.addEventListener('animationend', () => li.remove(), { once: true });
    setTimeout(() => li.remove(), 400); // garantia caso a animação esteja desativada
    URL.revokeObjectURL(item.previewUrl);

    updateReviewUI();
    if (!state.items.length) {
      showScreen('home');
    }
  }

  function updateReviewUI() {
    const n = state.items.length;
    const word = noun(state.items, n);
    const end = genderEnd(state.items);
    el.reviewCount.textContent = n === 1 ? `1 ${word} selecionad${end}` : `${n} ${word} selecionad${end}s`;
    el.btnSendLabel.textContent = `Enviar ${n} ${word}`;
    el.btnSend.disabled = n === 0;
  }

  function clearSelection() {
    state.items.forEach((it) => URL.revokeObjectURL(it.previewUrl));
    state.items = [];
    el.thumbs.innerHTML = '';
    addTileEl = null;
    addTile();
    updateReviewUI();
  }

  /* ------------------------------------------------------------------------
     PREPARO DA IMAGEM (redimensiona + converte para JPEG)
     Também remove metadados EXIF (ex.: localização GPS) das fotos.
     ------------------------------------------------------------------------ */
  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('decode_failed'));
      img.src = url;
    });
  }

  async function prepareImage(item) {
    try {
      const img = await loadImage(item.previewUrl);
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (!w || !h) throw new Error('empty_image');

      const scale = Math.min(1, CONFIG.MAX_DIMENSION / Math.max(w, h));
      const width = Math.round(w * scale);
      const height = Math.round(h * scale);

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';            // fundo branco p/ PNGs transparentes
      ctx.fillRect(0, 0, width, height);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, width, height); // navegadores modernos já respeitam a orientação EXIF

      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', CONFIG.JPEG_QUALITY));
      canvas.width = 0; canvas.height = 0;  // libera memória (importante no iOS)
      if (!blob) throw new Error('encode_failed');
      return { blob, mimeType: 'image/jpeg' };
    } catch (err) {
      // Navegador não conseguiu decodificar (ex.: HEIC fora do Safari): envia o original.
      if (item.file.size > CONFIG.MAX_ORIGINAL_BYTES) throw new UploadError('too_large', false);
      return { blob: item.file, mimeType: item.file.type || guessMime(item.file.name) };
    }
  }

  function guessMime(name) {
    const ext = (String(name).split('.').pop() || '').toLowerCase();
    return {
      jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
      heic: 'image/heic', heif: 'image/heif', gif: 'image/gif',
    }[ext] || 'application/octet-stream';
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
      reader.onerror = () => reject(new UploadError('read_failed', false));
      reader.readAsDataURL(blob);
    });
  }

  /* ------------------------------------------------------------------------
     COMUNICAÇÃO COM O GOOGLE APPS SCRIPT
     ------------------------------------------------------------------------ */
  class UploadError extends Error {
    constructor(code, retryable, message) {
      super(message || code);
      this.code = code;
      this.retryable = retryable;
    }
  }

  /**
   * Envia uma foto. Usa Content-Type "text/plain" de propósito: assim o
   * navegador faz uma requisição "simples" (sem preflight CORS), que é o
   * formato aceito pelos Web Apps do Apps Script.
   */
  async function postPhoto(payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CONFIG.REQUEST_TIMEOUT_MS);
    return postWith(payload, controller, timer);
  }

  async function postWith(payload, controller, timer) {
    let response;
    try {
      response = await fetch(CONFIG.UPLOAD_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'follow',
        signal: controller.signal,
      });
    } catch (err) {
      const timeout = err && err.name === 'AbortError';
      throw new UploadError(timeout ? 'timeout' : 'network', true);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new UploadError('http_' + response.status, response.status >= 500 || response.status === 429);
    }

    let data;
    try {
      data = await response.json();
    } catch (err) {
      throw new UploadError('bad_response', true);
    }

    if (!data || data.ok !== true) {
      const code = (data && data.error) || 'unknown';
      throw new UploadError(code, FATAL_ERRORS.indexOf(code) === -1, data && data.message);
    }
    return data;
  }

  async function uploadWithRetry(payload) {
    let lastError;
    for (let attempt = 1; attempt <= CONFIG.MAX_ATTEMPTS; attempt++) {
      if (!navigator.onLine) await waitForOnline(30000);
      try {
        return await postPhoto(payload);
      } catch (err) {
        lastError = err;
        if (!err.retryable || attempt === CONFIG.MAX_ATTEMPTS) break;
        // backoff exponencial com variação aleatória: ~1,5s, 3s, 6s…
        const delay = 1500 * Math.pow(2, attempt - 1) + Math.random() * 800;
        await sleep(delay);
      }
    }
    throw lastError;
  }

  function waitForOnline(timeoutMs) {
    return new Promise((resolve) => {
      const done = () => { window.removeEventListener('online', done); clearTimeout(t); resolve(); };
      const t = setTimeout(done, timeoutMs);
      window.addEventListener('online', done);
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ------------------------------------------------------------------------
     ENVIO DE VÍDEO EM PARTES
     1) video_start  → o Apps Script abre um upload retomável no Drive
     2) video_chunk  → cada parte (base64) é repassada ao Drive
     3) video_status → após uma falha, pergunta ao Drive até onde já recebeu
     ------------------------------------------------------------------------ */
  async function uploadVideo(item, meta, items) {
    const file = item.file;
    const size = file.size;
    const mimeType = file.type || guessMime(file.name);

    for (let restart = 0; restart < 2; restart++) {
      const started = await uploadWithRetry({
        action: 'video_start',
        filename: file.name || 'video',
        mimeType,
        size,
        guest: meta.guest,
        batch: meta.batchId,
        index: meta.index,
        total: meta.total,
      });
      const session = started.session;
      if (!session) throw new UploadError('bad_response', false);

      try {
        let offset = 0;
        while (offset < size) {
          const end = Math.min(offset + CONFIG.CHUNK_BYTES, size);
          const data = await blobToBase64(file.slice(offset, end));
          const res = await uploadChunkWithRetry({ action: 'video_chunk', session, start: offset, size, data }, session, size);
          if (res.done) { offset = size; break; }
          // O Drive informa quantos bytes já tem; continua a partir dali.
          offset = typeof res.next === 'number' ? res.next : end;
          item.fraction = offset / size;
          updateProgress(items);
        }
        item.fraction = 1;
        return;
      } catch (err) {
        // Sessão do Drive expirou (ex.: celular ficou muito tempo sem rede): recomeça o vídeo uma vez.
        if (err && err.code === 'session_expired' && restart === 0) { item.fraction = 0; continue; }
        throw err;
      }
    }
  }

  async function uploadChunkWithRetry(payload, session, size) {
    let lastError;
    for (let attempt = 1; attempt <= CONFIG.MAX_ATTEMPTS + 2; attempt++) {
      if (!navigator.onLine) await waitForOnline(30000);
      try {
        return await postPhoto(payload);
      } catch (err) {
        lastError = err;
        if (!err.retryable || attempt === CONFIG.MAX_ATTEMPTS + 2) break;
        await sleep(1500 * Math.pow(2, Math.min(attempt - 1, 3)) + Math.random() * 800);
        // A parte pode ter chegado ao Drive mesmo com erro na resposta: confere antes de reenviar.
        try {
          const status = await postPhoto({ action: 'video_status', session, size });
          if (status.done) return status;
          if (typeof status.next === 'number' && status.next !== payload.start) return status;
        } catch (e) {
          if (e && !e.retryable) throw e;
        }
      }
    }
    throw lastError;
  }

  /* ------------------------------------------------------------------------
     ENVIO
     ------------------------------------------------------------------------ */
  async function startUpload(items) {
    if (state.sending || !items.length) return;

    if (!CONFIG.UPLOAD_URL) {
      console.error('[Confra GM] CONFIG.UPLOAD_URL está vazio. Configure a URL do Web App em script.js.');
      toast('O envio ainda não foi configurado. Avise a organização do evento.', true);
      return;
    }
    if (!navigator.onLine) {
      toast('Você está sem internet. Conecte-se e tente novamente.', true);
      return;
    }

    const guest = el.guestName.value.trim().slice(0, 40);
    storage.set('confra_guest_name', guest);

    state.sending = true;
    const batchId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

    items.forEach((it) => { it.status = 'pending'; it.error = null; it.fraction = 0; });
    buildMiniList(items);
    const word = noun(items, items.length);
    const fem = genderEnd(items) === 'a';
    el.sendingTitle.textContent = `Enviando ${items.length === 1 ? (fem ? 'sua' : 'seu') : (fem ? 'suas' : 'seus')} ${word}…`;
    updateProgress(items);
    showScreen('sending');
    requestWakeLock();

    const queue = items.slice();
    const worker = async () => {
      while (queue.length) {
        const item = queue.shift();
        await processItem(item, { guest, batchId, total: items.length, index: items.indexOf(item) + 1 }, items);
      }
    };
    const workers = [];
    for (let i = 0; i < Math.min(CONFIG.CONCURRENCY, items.length); i++) workers.push(worker());
    await Promise.all(workers);

    state.sending = false;
    releaseWakeLock();
    showResult(items);
  }

  async function processItem(item, meta, items) {
    try {
      if (item.isVideo) {
        setStatus(item, 'uploading', items);
        await uploadVideo(item, meta, items);
        setStatus(item, 'done', items);
        return;
      }
      setStatus(item, 'processing', items);
      const prepared = await prepareImage(item);
      const data = await blobToBase64(prepared.blob);

      setStatus(item, 'uploading', items);
      await uploadWithRetry({
        filename: item.file.name || 'foto',
        mimeType: prepared.mimeType,
        data,
        guest: meta.guest,
        batch: meta.batchId,
        index: meta.index,
        total: meta.total,
      });
      setStatus(item, 'done', items);
    } catch (err) {
      item.error = err instanceof UploadError ? err : new UploadError('unknown', true, String(err));
      console.warn('[Confra GM] Falha ao enviar', item.file.name, item.error.code, item.error.message);
      setStatus(item, 'error', items);
    }
  }

  function setStatus(item, status, items) {
    item.status = status;
    if (item.miniEl) {
      item.miniEl.classList.toggle('is-working', status === 'processing' || status === 'uploading');
      item.miniEl.classList.toggle('is-done', status === 'done');
      item.miniEl.classList.toggle('is-error', status === 'error');
    }
    updateProgress(items);
  }

  // Peso de cada etapa no progresso total (cada foto vale 1).
  const STAGE_WEIGHT = { pending: 0, processing: 0.15, uploading: 0.45, done: 1, error: 1 };

  function updateProgress(items) {
    const total = items.length || 1;
    const sum = items.reduce((acc, it) => {
      if (it.isVideo && it.status === 'uploading') return acc + 0.05 + 0.9 * (it.fraction || 0);
      return acc + (STAGE_WEIGHT[it.status] || 0);
    }, 0);
    const pct = Math.round((sum / total) * 100);
    const sent = items.filter((it) => it.status === 'done').length;

    el.progressBar.style.strokeDashoffset = String(RING_LENGTH * (1 - sum / total));
    el.progressValue.textContent = pct + '%';
    el.progress.setAttribute('aria-valuenow', String(pct));
    const word = noun(items, items.length);
    const end = genderEnd(items);
    el.sendingText.textContent = items.length === 1
      ? (sent ? `${word[0].toUpperCase() + word.slice(1)} enviad${end}!` : `Enviando 1 ${word}`)
      : `${sent} de ${items.length} ${word} enviad${end}s`;
  }

  function buildMiniList(items) {
    el.miniList.innerHTML = '';
    items.forEach((item) => {
      const li = document.createElement('li');
      li.className = 'mini';
      const media = createPreview(item, () => media.remove());
      li.appendChild(media);
      item.miniEl = li;
      el.miniList.appendChild(li);
    });
  }

  /* ------------------------------------------------------------------------
     RESULTADO
     ------------------------------------------------------------------------ */
  let pendingRetry = [];

  function showResult(items) {
    const ok = items.filter((it) => it.status === 'done');
    const failed = items.filter((it) => it.status === 'error');
    pendingRetry = failed;

    const check = el.doneBadge.querySelector('.done__check');

    if (!failed.length) {
      // Sucesso total
      el.doneBadge.classList.remove('is-warning');
      check.setAttribute('d', 'M15 27l7 7 15-16');
      const w = noun(ok, ok.length);
      const e = genderEnd(ok);
      el.doneTitle.textContent = `${w[0].toUpperCase() + w.slice(1)} enviad${e}${ok.length === 1 ? '' : 's'} com sucesso!`;
      el.doneText.textContent = 'Obrigado por compartilhar esse momento com a gente.';
      el.btnRetry.hidden = true;
      el.doneActions.classList.remove('has-retry');
      // Libera as fotos enviadas da memória.
      clearSelection();
      showScreen('done');
      celebrate();
    } else {
      el.doneBadge.classList.add('is-warning');
      check.setAttribute('d', 'M26 14v14M26 36.5v.5');
      const w = noun(items, items.length);
      const fem = genderEnd(items) === 'a';
      const poss = items.length === 1 ? (fem ? 'sua' : 'seu') : (fem ? 'suas' : 'seus');
      el.doneTitle.textContent = ok.length
        ? `${ok.length} de ${items.length} ${w} enviad${fem ? 'a' : 'o'}s`
        : `Não conseguimos enviar ${poss} ${w}`;
      el.doneText.textContent = describeFailure(failed);
      el.btnRetry.hidden = !failed.some((it) => it.error && it.error.retryable);
      el.btnRetryLabel.textContent = failed.length === 1 ? 'Tentar enviar novamente' : `Tentar enviar ${failed.length} ${noun(failed, failed.length)} novamente`;
      el.doneActions.classList.toggle('has-retry', !el.btnRetry.hidden);

      // Mantém somente as que falharam na seleção (para nova tentativa).
      ok.forEach((it) => URL.revokeObjectURL(it.previewUrl));
      ok.forEach((it) => it.el && it.el.remove());
      state.items = failed;
      updateReviewUI();
      showScreen('done');
    }
  }

  function describeFailure(failed) {
    const codes = failed.map((it) => (it.error && it.error.code) || 'unknown');
    if (codes.includes('closed')) return 'O envio para este álbum está encerrado. Obrigado pela participação!';
    if (codes.every((c) => c === 'too_large' || c === 'invalid_type' || c === 'invalid_image')) {
      return 'O formato ou o tamanho destes arquivos não é suportado. Tente escolher outros.';
    }
    if (!navigator.onLine || codes.some((c) => c === 'network' || c === 'timeout')) {
      return 'Parece que a conexão caiu durante o envio. Verifique sua internet (Wi-Fi ou dados móveis) e tente novamente.';
    }
    return 'Tivemos uma instabilidade ao salvar os arquivos. Aguarde alguns segundos e tente novamente.';
  }

  function resetToHome(openPicker) {
    clearSelection();
    el.doneActions.classList.remove('has-retry');
    showScreen('home');
    if (openPicker) setTimeout(openSheet, 250);
  }

  // Confete discreto nas cores do evento.
  function celebrate() {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const colors = ['#ffffff', '#7fb0ff', '#2f6bff', '#dbe7ff', '#4f86ff'];
    for (let i = 0; i < 36; i++) {
      const c = document.createElement('span');
      c.className = 'confetti';
      c.style.left = Math.random() * 100 + 'vw';
      c.style.background = colors[i % colors.length];
      c.style.setProperty('--dx', (Math.random() * 120 - 60) + 'px');
      c.style.setProperty('--rot', (Math.random() * 720 + 180) + 'deg');
      c.style.animationDuration = (2.2 + Math.random() * 1.8) + 's';
      c.style.animationDelay = (Math.random() * 0.5) + 's';
      c.addEventListener('animationend', () => c.remove());
      document.body.appendChild(c);
    }
  }

  /* ------------------------------------------------------------------------
     UTILITÁRIOS
     ------------------------------------------------------------------------ */
  let toastTimer = null;
  function toast(message, isError) {
    el.toast.textContent = message;
    el.toast.classList.toggle('is-error', !!isError);
    el.toast.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('is-visible'), 4200);
  }

  function plural(n, one, many) { return n === 1 ? `1 ${one}` : `${n} ${many}`; }

  // localStorage pode falhar (aba anônima, bloqueio): nunca deixa quebrar o app.
  const storage = {
    get(key) { try { return localStorage.getItem(key) || ''; } catch (e) { return ''; } },
    set(key, value) { try { localStorage.setItem(key, value); } catch (e) { /* ignora */ } },
  };

  // Mantém a tela acesa durante o envio (quando suportado).
  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator) state.wakeLock = await navigator.wakeLock.request('screen');
    } catch (e) { /* opcional */ }
  }
  function releaseWakeLock() {
    try { if (state.wakeLock) state.wakeLock.release(); } catch (e) { /* ignora */ }
    state.wakeLock = null;
  }

  /* ------------------------------------------------------------------------
     EVENTOS
     ------------------------------------------------------------------------ */
  document.addEventListener('click', (event) => {
    const target = event.target.closest('[data-action]');
    if (!target) return;
    switch (target.dataset.action) {
      case 'open-picker': openSheet(); break;
      case 'close-picker': closeSheet(); break;
      case 'remove': removeItem(Number(target.dataset.id)); break;
      case 'cancel-review': resetToHome(false); break;
      case 'send': startUpload(state.items.slice()); break;
      case 'retry': startUpload(pendingRetry.slice()); break;
      case 'more': resetToHome(true); break;
    }
  });

  // Fecha o sheet logo após tocar numa opção (o seletor nativo abre por cima).
  el.sheet.querySelectorAll('.option').forEach((opt) => {
    opt.addEventListener('click', () => setTimeout(closeSheet, 300));
  });

  el.inputCamera.addEventListener('change', onFilesChosen);
  el.inputVideo.addEventListener('change', onFilesChosen);
  el.inputGallery.addEventListener('change', onFilesChosen);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && el.sheet.classList.contains('is-open')) closeSheet();
  });

  // Avisa antes de sair da página no meio de um envio.
  window.addEventListener('beforeunload', (e) => {
    if (state.sending) { e.preventDefault(); e.returnValue = ''; }
  });

  // Reativa o wake lock se o usuário voltar para a aba durante o envio.
  document.addEventListener('visibilitychange', () => {
    if (state.sending && document.visibilityState === 'visible') requestWakeLock();
  });

  window.addEventListener('offline', () => {
    if (state.sending) toast('Conexão perdida. Vamos tentar de novo assim que a internet voltar.', true);
  });

  /* ------------------------------------------------------------------------
     INICIALIZAÇÃO
     ------------------------------------------------------------------------ */
  el.guestName.value = storage.get('confra_guest_name');
  addTile();
  updateReviewUI();
  if (!CONFIG.UPLOAD_URL) {
    console.warn('[Confra GM] Defina CONFIG.UPLOAD_URL em script.js com a URL do Web App do Apps Script.');
  }
})();
