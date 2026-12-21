# Backend (Google Apps Script) — fotos e vídeos

O site envia os arquivos para um Web App do Google Apps Script, que grava tudo numa pasta privada do Google Drive.
Os vídeos são grandes demais para uma requisição só, por isso vão em partes de 4 MB. O Apps Script repassa cada parte ao Drive.

## Como atualizar o script que já está publicado

1. Abra o projeto do Apps Script que já recebe as fotos (o mesmo da URL em `script.js` → `UPLOAD_URL`).
2. Antes de apagar o código antigo, **copie o ID da pasta do Drive** que ele usa.
3. Substitua todo o conteúdo de `Code.gs` pelo arquivo [`Code.gs`](Code.gs) desta pasta.
4. Em `SETTINGS.FOLDER_ID`, cole o ID da pasta (o trecho da URL da pasta depois de `/folders/`).
5. No editor, selecione a função `autorizar` e clique em **Executar**. Aceite as permissões: acesso ao Drive e a "serviços externos", que é o envio de vídeo para o Drive.
6. **Implantar → Gerenciar implantações → ✏️ Editar → Versão: Nova versão → Implantar.**
   Assim a URL continua a mesma e não é preciso mexer no `script.js`.
   A implantação deve continuar com "Executar como: Eu" e "Quem pode acessar: Qualquer pessoa".

## Ajustes

| Onde | O quê |
| --- | --- |
| `SETTINGS.ACCEPTING` | `false` encerra o recebimento: o site avisa que o álbum está fechado |
| `SETTINGS.MAX_VIDEO_BYTES` | Tamanho máximo de cada vídeo (padrão: 500 MB). Mantenha igual a `MAX_VIDEO_BYTES` no `script.js` |
| `SETTINGS.MAX_PHOTO_BYTES` | Tamanho máximo de cada foto |

Nomes dos arquivos no Drive: `AAAA-MM-DD_HH-mm-ss_nome-do-convidado_nome-original.ext`.
