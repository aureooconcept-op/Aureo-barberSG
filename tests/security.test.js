// Pruebas de seguridad de la fase 0. Corren sobre una base temporal local, nunca sobre producción.
// Uso: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), cr = require('crypto');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aureo-test-'));
process.env.TURSO_DATABASE_URL = 'file:' + path.join(dir, 'test.db');
process.env.INIT_PASS = 'inicial-123';
process.env.SECRET = 'secreto-de-prueba';
delete process.env.VERCEL; delete process.env.ALLOW_LOCAL_ICS;
const app = require('../api/index.js');

let srv, base;
before(async () => { srv = app.listen(0); await new Promise(ok => srv.on('listening', ok)); base = 'http://127.0.0.1:' + srv.address().port; });
after(() => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });

// Cliente mínimo con su propia cookie de sesión
const client = () => {
  const c = { jar: '' };
  c.call = async (p, method = 'GET', body) => {
    const r = await fetch(base + '/api/' + p, { method, headers: { 'Content-Type': 'application/json', Cookie: c.jar }, body: body && JSON.stringify(body) });
    const t = (r.headers.getSetCookie?.() || []).find(x => x.startsWith('t=')); if (t) c.jar = t.split(';')[0];
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  c.login = (username, password) => c.call('login', 'POST', { username, password });
  return c;
};
// Inicia sesión con la clave inicial y la cambia (requisito para usar el sistema)
const ready = async (user, pass = 'nueva-' + user) => {
  const c = client(); assert.equal((await c.login(user, 'inicial-123')).status, 200);
  assert.equal((await c.call('password', 'PUT', { current: 'inicial-123', password: pass })).status, 200);
  return c;
};

test('con la clave inicial solo se puede cambiar la clave', async () => {
  const c = client(); await c.login('admin2', 'inicial-123');
  assert.equal((await c.call('boot')).status, 200);
  const r = await c.call('day'); assert.equal(r.status, 403); assert.equal(r.body.must_change, 1);
  await c.call('password', 'PUT', { current: 'inicial-123', password: 'otra-clave-1' });
  assert.equal((await c.call('day')).status, 200);
});

test('cambiar la clave cierra las demás sesiones y mantiene la actual', async () => {
  const a = await ready('barbero1', 'clave-b1');
  const b = client(); await b.login('barbero1', 'clave-b1');
  assert.equal((await b.call('day')).status, 200);
  assert.equal((await a.call('password', 'PUT', { current: 'clave-b1', password: 'clave-b1-2' })).status, 200);
  assert.equal((await b.call('day')).status, 401, 'el otro dispositivo queda fuera');
  assert.equal((await a.call('day')).status, 200, 'este dispositivo sigue dentro');
});

test('cerrar sesión en todos los dispositivos invalida las cookies copiadas', async () => {
  const a = await ready('barbero2', 'clave-b2');
  const copia = client(); copia.jar = a.jar;
  assert.equal((await copia.call('day')).status, 200);
  assert.equal((await a.call('logout-all', 'POST')).status, 200);
  assert.equal((await copia.call('day')).status, 401);
});

test('las cookies del formato anterior siguen sirviendo hasta que se cierren las sesiones', async () => {
  const a = await ready('barbero3', 'clave-b3');
  const id = (await a.call('me')).body.id, ver = Number(a.jar.split('.')[2]);
  assert.ok(ver >= 1, 'cambiar la clave subió la versión');
  // Cookie antigua (id.vence.firma) = versión 0: ya no sirve porque la versión cambió
  const b = id + '.' + (Date.now() + 864e5), old = client();
  old.jar = 't=' + b + '.' + cr.createHmac('sha256', 'secreto-de-prueba').update(b).digest('hex');
  assert.equal((await old.call('day')).status, 401);
  // Un usuario que nunca cambió de versión sí entra con la cookie antigua
  const adm = client(); await adm.login('admin1', 'inicial-123');
  const aid = (await adm.call('me')).body.id, b2 = aid + '.' + (Date.now() + 864e5), old2 = client();
  old2.jar = 't=' + b2 + '.' + cr.createHmac('sha256', 'secreto-de-prueba').update(b2).digest('hex');
  assert.equal((await old2.call('boot')).status, 200);
  const forged = client(); forged.jar = 't=' + b2 + '.' + 'f'.repeat(64);
  assert.equal((await forged.call('boot')).status, 401, 'firma falsa');
});

test('5 intentos fallidos bloquean el usuario 15 minutos', async () => {
  const c = client();
  for (let i = 0; i < 5; i++) assert.equal((await c.login('barbero4', 'mala')).status, 401);
  const r = await c.login('barbero4', 'inicial-123');
  assert.equal(r.status, 429); assert.match(r.body.error, /Espera \d+ minutos/);
  assert.equal((await client().login('barbero5', 'inicial-123')).status, 200, 'otros usuarios no se afectan');
});

test('usuario nuevo recibe clave temporal aleatoria; el admin no cambia la suya por esta vía', async () => {
  const adm = await ready('admin1', 'clave-admin1');
  const r = await adm.call('users', 'POST', { name: 'Nueva Persona', username: 'nueva', role: 'barbero', active: true });
  assert.equal(r.status, 200); assert.match(r.body.temp, /^[a-z2-9]{10}$/);
  const n = client(); assert.equal((await n.login('nueva', r.body.temp)).status, 200);
  assert.equal((await n.call('day')).status, 403, 'debe cambiar la clave');
  assert.equal((await client().login('nueva', 'cambiar123')).status, 401, 'ya no existe la clave fija');
  const me = (await adm.call('me')).body;
  assert.equal((await adm.call('users', 'POST', { id: me.id, name: me.name, username: 'admin1', role: 'admin', active: true, password: 'x-123456' })).status, 400);
});

test('clave nueva o desactivación por el admin cierra las sesiones de esa persona', async () => {
  const adm = client(); await adm.login('admin1', 'clave-admin1');
  const b = await ready('barbero5', 'clave-b5');
  const bid = (await b.call('me')).body.id;
  assert.equal((await adm.call('users', 'POST', { id: bid, name: 'Barbero 5', username: 'barbero5', role: 'barbero', active: true, password: 'temporal-55' })).status, 200);
  assert.equal((await b.call('day')).status, 401);
  const b2 = client(); await b2.login('barbero5', 'temporal-55'); await b2.call('password', 'PUT', { current: 'temporal-55', password: 'clave-b5-2' });
  assert.equal((await adm.call('users', 'POST', { id: bid, name: 'Barbero 5', username: 'barbero5', role: 'barbero', active: false })).status, 200);
  assert.equal((await b2.call('day')).status, 401);
});

test('el calendario personal no puede apuntar a direcciones internas', async () => {
  const c = client(); assert.equal((await c.login('barbero2', 'clave-b2')).status, 200);
  for (const url of ['https://127.0.0.1/cal.ics', 'https://localhost/cal.ics', 'http://169.254.169.254/latest', 'https://[::1]/x.ics', 'https://10.0.0.5/x.ics', 'https://[::ffff:127.0.0.1]/x.ics']) {
    const r = await c.call('sync/ext', 'PUT', { url });
    assert.equal(r.status, 400, url); assert.match(r.body.error, /no está permitido|empieza por/, url);
  }
});

test('los errores internos no muestran detalles técnicos', async () => {
  const adm = client(); await adm.login('admin1', 'clave-admin1');
  assert.equal((await adm.call('catalog/services', 'PUT', { items: 'no-es-lista' })).status, 400); // entrada inválida: se rechaza con un mensaje claro
  const r = await adm.call('stats?from=no-es-fecha&to=tampoco'); // provoca una excepción en el servidor
  assert.equal(r.status, 500); assert.equal(r.body.error, 'Algo salió mal en el servidor. Intenta de nuevo.');
});

test('la copia de seguridad es solo para administradores y se puede restaurar completa', async () => {
  const adm = client(); await adm.login('admin1', 'clave-admin1');
  assert.equal((await fetch(base + '/api/backup')).status, 401);
  const nb = client(); await nb.login('barbero1', 'clave-b1-2');
  assert.equal((await fetch(base + '/api/backup', { headers: { Cookie: nb.jar } })).status, 403);
  const r = await fetch(base + '/api/backup', { headers: { Cookie: adm.jar } });
  assert.equal(r.status, 200); assert.match(r.headers.get('content-disposition'), /aureo-respaldo-\d{4}-\d\d-\d\d\.sql/);
  const sql = await r.text(), counts = JSON.parse(r.headers.get('x-backup-rows'));
  assert.match(sql, /^-- Copia de seguridad/); assert.ok(counts.users >= 8);
  // Restaurar en una base nueva y comparar filas por tabla
  const { createClient } = require('@libsql/client'), db2 = createClient({ url: 'file:' + path.join(dir, 'restaurada.db') });
  await db2.executeMultiple(sql);
  for (const [t, n] of Object.entries(counts)) assert.equal(Number((await db2.execute(`SELECT COUNT(*) n FROM "${t}"`)).rows[0].n), n, t);
  db2.close();
});
