// Aplicación de Android: sesión por token (sin cookies), orígenes permitidos y manifiesto por negocio. Base temporal local.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aureo-app-'));
process.env.TURSO_DATABASE_URL = 'file:' + path.join(dir, 'test.db');
process.env.INIT_PASS = 'inicial-123';
process.env.SECRET = 'secreto-de-prueba';
process.env.SUPERADMIN_USER = 'duena.plataforma';
process.env.SUPERADMIN_PASS = 'clave-inicial-plataforma';
delete process.env.VERCEL;
const app = require('../api/index.js');

let srv, base;
const APP = 'https://localhost';
// Petición como la app: sin cookies, con Origin de la app y el token en Authorization
const call = async (p, { method = 'GET', body, token, origin = APP, client = 'app', cookie } = {}) => {
  const h = { 'Content-Type': 'application/json' }; if (origin) h.Origin = origin; if (client) h['X-Client'] = client; if (token) h.Authorization = 'Bearer ' + token; if (cookie) h.Cookie = cookie;
  const r = await fetch(base + '/api/' + p, { method, headers: h, body: body && JSON.stringify(body) });
  const ct = r.headers.get('content-type') || ''; return { status: r.status, headers: r.headers, body: ct.includes('json') ? await r.json() : await r.text() };
};
let tok;
before(async () => { srv = app.listen(0); await new Promise(ok => srv.on('listening', ok)); base = 'http://127.0.0.1:' + srv.address().port; });
after(() => { srv?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('1 · la app entra con token: el login lo devuelve solo a la app, y el cambio de clave entrega uno nuevo', async () => {
  const web = await call('login', { method: 'POST', body: { username: 'admin1', password: 'inicial-123' }, origin: null, client: null });
  assert.equal(web.status, 200); assert.equal(web.body.token, undefined, 'la web no recibe el token en la respuesta');
  const r = await call('login', { method: 'POST', body: { username: 'admin1', password: 'inicial-123' } });
  assert.equal(r.status, 200); assert.match(r.body.token, /^\d+\.\d+\.\d+\.[\w-]+$/);
  assert.equal(r.headers.get('access-control-allow-origin'), APP);
  assert.equal(r.headers.get('access-control-allow-credentials'), null, 'nunca con cookies entre orígenes');
  const pw = await call('password', { method: 'PUT', body: { current: 'inicial-123', password: 'clave-app-123' }, token: r.body.token });
  assert.equal(pw.status, 200); assert.ok(pw.body.token && pw.body.token != r.body.token);
  assert.equal((await call('boot', { token: r.body.token })).status, 401, 'el token anterior deja de servir al cambiar la clave');
  tok = pw.body.token;
  const b = await call('boot', { token: tok }); assert.equal(b.status, 200); assert.equal(b.body.u.name, 'Admin 1'); assert.equal(b.body.biz.slug, 'aureo');
});

test('2 · token falso, alterado o de soporte: no entra', async () => {
  for (const t of ['1.9999999999999.0.firmafalsa', tok.slice(0, -2) + 'xx', 's.1.1.9999999999999.0.abc']) assert.equal((await call('boot', { token: t })).status, 401, t);
  assert.equal((await call('boot', { token: 'a b' })).status, 401);
});

test('3 · preflight: solo los orígenes de la app; otros sitios no reciben permiso', async () => {
  const ok = await fetch(base + '/api/boot', { method: 'OPTIONS', headers: { Origin: APP, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization,x-client' } });
  assert.equal(ok.status, 204); assert.equal(ok.headers.get('access-control-allow-origin'), APP); assert.match(ok.headers.get('access-control-allow-headers'), /Authorization/);
  const bad = await call('boot', { token: tok, origin: 'https://sitio-malo.example' });
  assert.equal(bad.headers.get('access-control-allow-origin'), null, 'un sitio extraño no puede leer la respuesta');
  const plat = await fetch(base + '/api/platform/me', { method: 'OPTIONS', headers: { Origin: APP, 'Access-Control-Request-Method': 'GET' } });
  assert.equal(plat.headers.get('access-control-allow-origin'), null, 'la página central no se abre a la app');
});

test('4 · con token la app usa el panel igual que la web y cerrar sesión no rompe nada', async () => {
  for (const p of ['day', 'catalog', 'sync', 'clients', 'appointments?from=' + new Date().toISOString().slice(0, 10)]) assert.equal((await call(p, { token: tok })).status, 200, p);
  assert.equal((await call('logout', { method: 'POST', token: tok })).status, 200);
});

test('5 · manifiesto por negocio para instalar en la pantalla de inicio', async () => {
  const r = await fetch(base + '/api/public/manifest?b=aureo'); assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /manifest\+json/);
  const m = await r.json(); assert.equal(m.start_url, '/'); assert.equal(m.display, 'standalone'); assert.ok(m.icons.length >= 2);
  assert.equal((await fetch(base + '/api/public/manifest?b=no-existe')).status, 404);
  for (const f of ['app-icon-180.png', 'app-icon-192.png', 'app-icon-512.png']) assert.equal((await fetch(base + '/' + f)).status, 200, f);
});
