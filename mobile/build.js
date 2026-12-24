// Prepara la carpeta www/ de la aplicación de Android a partir de la MISMA página de la web (public/index.html):
// no se duplica código. Solo se agrega la dirección del servidor y el nombre de la app.
// Uso: node build.js   (variables opcionales APP_SERVER y APP_NAME)
const fs = require('fs'), path = require('path');
const SRC = path.join(__dirname, '..', 'public'), OUT = path.join(__dirname, 'www');
const SERVER = (process.env.APP_SERVER || 'https://barber-puce-one-54.vercel.app').replace(/\/+$/, '');
const NAME = process.env.APP_NAME || require('./capacitor.config.json').appName;
if (!/^https:\/\/[a-z0-9.-]+$/.test(SERVER)) throw Error('APP_SERVER debe ser https://dominio');
fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT);
let html = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8');
const cfg = `<script>window.APP_SERVER=${JSON.stringify(SERVER)};window.APP_NAME=${JSON.stringify(NAME)}</script>`;
html = html.replace('<head>', '<head>' + cfg)
  .replace(/<link rel="manifest"[^>]*>/, '') // la app no se instala como página web
  .replace(/<title>[^<]*<\/title>/, `<title>${NAME}</title>`);
if (!html.includes('window.APP_SERVER')) throw Error('No se pudo preparar index.html');
fs.writeFileSync(path.join(OUT, 'index.html'), html);
for (const f of ['icon.svg', 'app-icon-192.png', 'app-icon-512.png']) fs.copyFileSync(path.join(SRC, f), path.join(OUT, f));
console.log('www/ lista ·', NAME, '·', SERVER);
