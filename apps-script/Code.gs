/* ==========================================================================
   Confraternização Grupo Meirelles 2026 — backend (Google Apps Script)
   --------------------------------------------------------------------------
   Recebe fotos e vídeos enviados pelo site e grava tudo numa pasta privada
   do Google Drive. Nada pode ser listado, baixado ou excluído por aqui.

   FOTOS  → 1 requisição por foto: { filename, mimeType, data(base64), guest, batch, index, total }
   VÍDEOS → enviados em partes, para não estourar o limite de ~50 MB por requisição:
            { action: 'video_start',  filename, mimeType, size, guest, batch, index, total }
              → { ok, session }   (abre um "upload retomável" no Google Drive)
            { action: 'video_chunk',  session, start, size, data(base64) }
              → { ok, next } ou { ok, done: true, id }
            { action: 'video_status', session, size }
              → { ok, next } ou { ok, done: true }

   Como publicar: veja apps-script/LEIA-ME.md
   ========================================================================== */

const SETTINGS = {
  FOLDER_ID: 'COLE_AQUI_O_ID_DA_PASTA_DO_DRIVE', // trecho da URL da pasta depois de /folders/
  ACCEPTING: true,                               // false = encerra o recebimento ("closed")
  MAX_PHOTO_BYTES: 25 * 1024 * 1024,
  MAX_VIDEO_BYTES: 500 * 1024 * 1024,            // deve bater com MAX_VIDEO_BYTES do script.js
};

const DRIVE_UPLOAD_PREFIX = 'https://www.googleapis.com/upload/drive/v3/files?';

function doPost(e) {
  try {
    if (!SETTINGS.FOLDER_ID || SETTINGS.FOLDER_ID.indexOf('COLE_AQUI') === 0) return fail('not_configured');
    if (!SETTINGS.ACCEPTING) return fail('closed');

    let body;
    try {
      body = JSON.parse(e.postData.contents);
    } catch (err) {
      return fail('bad_request');
    }

    switch (body.action || 'photo') {
      case 'photo': return savePhoto(body);
      case 'video_start': return startVideo(body);
      case 'video_chunk': return videoChunk(body);
      case 'video_status': return videoStatus(body);
      default: return fail('bad_request');
    }
  } catch (err) {
    console.error(err && err.stack || err);
    return fail('server_error', String(err && err.message || err));
  }
}

function doGet() {
  return json({ ok: true, service: 'confra-grupo-meirelles' });
}

/* ---------------------------------------------------------------- FOTOS */
function savePhoto(body) {
  const mimeType = String(body.mimeType || '');
  if (mimeType.indexOf('image/') !== 0) return fail('invalid_type');
  if (!body.data) return fail('bad_request');

  let bytes;
  try {
    bytes = Utilities.base64Decode(body.data);
  } catch (err) {
    return fail('invalid_image');
  }
  if (!bytes.length) return fail('invalid_image');
  if (bytes.length > SETTINGS.MAX_PHOTO_BYTES) return fail('too_large');

  const name = buildName(body, extensionFor(mimeType, body.filename, 'jpg'));
  const blob = Utilities.newBlob(bytes, mimeType, name);
  const file = DriveApp.getFolderById(SETTINGS.FOLDER_ID).createFile(blob);
  return json({ ok: true, id: file.getId() });
}

/* ---------------------------------------------------------------- VÍDEOS */
function startVideo(body) {
  const mimeType = String(body.mimeType || '');
  const size = Number(body.size);
  if (mimeType.indexOf('video/') !== 0) return fail('invalid_type');
  if (!(size > 0)) return fail('bad_request');
  if (size > SETTINGS.MAX_VIDEO_BYTES) return fail('too_large');

  const name = buildName(body, extensionFor(mimeType, body.filename, 'mp4'));
  const res = UrlFetchApp.fetch(DRIVE_UPLOAD_PREFIX + 'uploadType=resumable&supportsAllDrives=true', {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: {
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
      'X-Upload-Content-Type': mimeType,
      'X-Upload-Content-Length': String(size),
    },
    payload: JSON.stringify({ name: name, parents: [SETTINGS.FOLDER_ID], mimeType: mimeType }),
    muteHttpExceptions: true,
  });

  const headers = res.getHeaders();
  const session = headers.Location || headers.location;
  if (res.getResponseCode() !== 200 || !session) {
    console.error('Falha ao abrir upload retomável', res.getResponseCode(), res.getContentText());
    return fail('server_error');
  }
  return json({ ok: true, session: session });
}

function videoChunk(body) {
  const session = checkSession(body.session);
  const size = Number(body.size);
  const start = Number(body.start);
  if (!session) return fail('bad_session');
  if (!(size > 0) || !(start >= 0) || !body.data) return fail('bad_request');

  const bytes = Utilities.base64Decode(body.data);
  if (!bytes.length || start + bytes.length > size) return fail('bad_request');

  const res = UrlFetchApp.fetch(session, {
    method: 'put',
    contentType: 'application/octet-stream',
    headers: { 'Content-Range': 'bytes ' + start + '-' + (start + bytes.length - 1) + '/' + size },
    payload: bytes,
    muteHttpExceptions: true,
    followRedirects: false,
  });
  return driveProgress(res);
}

function videoStatus(body) {
  const session = checkSession(body.session);
  const size = Number(body.size);
  if (!session) return fail('bad_session');
  if (!(size > 0)) return fail('bad_request');

  const res = UrlFetchApp.fetch(session, {
    method: 'put',
    headers: { 'Content-Range': 'bytes */' + size },
    muteHttpExceptions: true,
    followRedirects: false,
  });
  return driveProgress(res);
}

// Traduz a resposta do Drive: 308 = falta parte, 200/201 = vídeo completo.
function driveProgress(res) {
  const code = res.getResponseCode();
  if (code === 200 || code === 201) {
    let id = null;
    try { id = JSON.parse(res.getContentText()).id; } catch (err) { /* ignora */ }
    return json({ ok: true, done: true, id: id });
  }
  if (code === 308) {
    const headers = res.getHeaders();
    const range = headers.Range || headers.range; // ex.: "bytes=0-4194303"
    const m = range && /bytes=0-(\d+)/.exec(range);
    return json({ ok: true, next: m ? Number(m[1]) + 1 : 0 });
  }
  if (code === 404 || code === 410) return fail('session_expired');
  console.error('Drive respondeu', code, res.getContentText());
  return fail('server_error');
}

// Só aceita URLs de upload do próprio Google Drive (evita usar o script para acessar outros endereços).
function checkSession(session) {
  session = String(session || '');
  if (session.indexOf(DRIVE_UPLOAD_PREFIX) !== 0 || session.indexOf('upload_id=') === -1) return null;
  return session;
}

/* ---------------------------------------------------------------- UTILITÁRIOS */
function buildName(body, ext) {
  const stamp = Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'yyyy-MM-dd_HH-mm-ss');
  const guest = clean(body.guest) || 'convidado';
  const base = clean(String(body.filename || '').replace(/\.[^.]+$/, '')) || 'arquivo';
  return [stamp, guest, base].join('_') + '.' + ext;
}

function clean(text) {
  return String(text || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-')
    .slice(0, 40);
}

function extensionFor(mimeType, filename, fallback) {
  const map = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/gif': 'gif',
    'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/3gpp': '3gp', 'video/x-matroska': 'mkv',
  };
  if (map[mimeType]) return map[mimeType];
  const fromName = (/\.([a-z0-9]{2,5})$/i.exec(String(filename || '')) || [])[1];
  return fromName ? fromName.toLowerCase() : fallback;
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function fail(code, message) {
  return json({ ok: false, error: code, message: message || code });
}

// Execute uma vez pelo editor para autorizar o acesso ao Drive e a requisições externas.
function autorizar() {
  DriveApp.getFolderById(SETTINGS.FOLDER_ID).getName();
  UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/about?fields=user', {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
  });
}
