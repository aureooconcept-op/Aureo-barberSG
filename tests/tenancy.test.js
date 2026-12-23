// Pruebas de la fase 1 (preparación multi-negocio). Base temporal local, nunca producción.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aureo-tenancy-'));
process.env.TURSO_DATABASE_URL = 'file:' + path.join(dir, 'test.db');
process.env.INIT_PASS = 'inicial-123';
process.env.SECRET = 'secreto-de-prueba';
delete process.env.VERCEL;
const app = require('../api/index.js');
const { createClient } = require('@libsql/client');
const db = createClient({ url: process.env.TURSO_DATABASE_URL });
const q1 = async (sql, args = []) => (await db.execute({ sql, args })).rows[0];

let srv, base, jar = '';
const api = async (p, method = 'GET', body) => {
  const r = await fetch(base + '/api/' + p, { method, headers: { 'Content-Type': 'application/json', Cookie: jar }, body: body && JSON.stringify(body) });
  const t = (r.headers.getSetCookie?.() || []).find(x => x.startsWith('t=')); if (t) jar = t.split(';')[0];
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const day = n => new Date(Date.now() - 5 * 36e5 + n * 864e5).toISOString().slice(0, 10);
before(async () => {
  srv = app.listen(0); await new Promise(ok => srv.on('listening', ok)); base = 'http://127.0.0.1:' + srv.address().port;
  await api('login', 'POST', { username: 'admin1', password: 'inicial-123' });
  await api('password', 'PUT', { current: 'inicial-123', password: 'clave-admin' });
});
after(() => { srv.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const TABLES = ['clients', 'services', 'products', 'cuts', 'sales', 'appointments', 'availability', 'timeoff', 'payouts', 'push_subs', 'ext_busy'];

test('existe el negocio ÁUREO con id 1 y todas las tablas tienen business_id', async () => {
  const b = await q1('SELECT id,slug,type,status FROM businesses');
  assert.deepEqual({ ...b }, { id: 1, slug: 'aureo', type: 'barberia', status: 'activo' });
  for (const t of TABLES) assert.ok(await q1(`SELECT 1 x FROM pragma_table_info('${t}') WHERE name='business_id'`), t);
});

test('lo que se crea con el código actual queda en el negocio 1', async () => {
  const info = (await api('public/info')).body, svc = info.services[0].id;
  const s = (await api(`public/slots?service=${svc}&date=${day(2)}`)).body.slots;
  assert.equal((await api('public/book', 'POST', { service_id: svc, date: day(2), time: s[0], name: 'Cliente Uno', phone: '3001234567', consent: 1 })).status, 200);
  assert.equal((await api('cuts', 'POST', { service_id: svc, barber_id: info.barbers[0].id })).status, 200);
  assert.equal((await api('timeoff', 'POST', { date: day(6), note: 'Festivo' })).status, 200);
  for (const t of TABLES) assert.equal(Number((await q1(`SELECT COUNT(*) n FROM ${t} WHERE business_id IS NOT 1`)).n), 0, t);
  assert.ok(Number((await q1('SELECT COUNT(*) n FROM appointments')).n) >= 1);
});

test('membresías: una por usuario, roles correctos y un dueño', async () => {
  const r = await q1("SELECT (SELECT COUNT(*) FROM users) u,(SELECT COUNT(*) FROM memberships WHERE business_id=1) m,(SELECT COUNT(*) FROM memberships WHERE role='owner') o,(SELECT COUNT(*) FROM memberships m JOIN users u ON u.id=m.user_id WHERE (u.role='barbero')!=(m.role='staff')) bad");
  assert.equal(Number(r.u), Number(r.m)); assert.equal(Number(r.o), 1); assert.equal(Number(r.bad), 0);
  assert.equal((await q1("SELECT u.username FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.role='owner'")).username, 'admin1');
});

test('cambios en usuarios, almuerzo y ajustes se copian a membresías y ajustes del negocio', async () => {
  const n = await api('users', 'POST', { name: 'Nueva', username: 'nueva', role: 'barbero', active: true });
  assert.equal(n.status, 200);
  const uid = Number((await q1("SELECT id FROM users WHERE username='nueva'")).id);
  assert.equal((await q1('SELECT role FROM memberships WHERE user_id=? AND business_id=1', [uid])).role, 'staff');
  await api('lunch', 'PUT', { barber_id: uid, lunch: '13:30' });
  assert.equal((await q1('SELECT lunch FROM memberships WHERE user_id=?', [uid])).lunch, '13:30');
  await api('users', 'POST', { id: uid, name: 'Nueva', username: 'nueva', role: 'admin', active: false });
  assert.deepEqual({ ...(await q1('SELECT role,active FROM memberships WHERE user_id=?', [uid])) }, { role: 'admin', active: 0 });
  await api('settings', 'PUT', { rent_weekly: 150000, biz_name: 'ÁUREO Prueba', models: [{ id: Number((await q1("SELECT id FROM users WHERE username='barbero1'")).id), model: 'split' }] });
  assert.equal(Number((await q1("SELECT value FROM business_settings WHERE business_id=1 AND key='rent_weekly'")).value), 150000);
  assert.equal(Number((await q1("SELECT COUNT(*) n FROM settings s JOIN business_settings b ON b.key=s.key AND b.business_id=1 WHERE b.value IS NOT s.value")).n), 0, 'copia idéntica');
  assert.equal((await q1("SELECT m.model FROM memberships m JOIN users u ON u.id=m.user_id WHERE u.username='barbero1'")).model, 'split');
  assert.equal(Number((await q1("SELECT COUNT(*) n FROM business_settings WHERE key LIKE 'vapid%'")).n), 0, 'las llaves de avisos son de la plataforma');
});

test('la verificación muestra todo listo y solo la ve un administrador', async () => {
  const r = await api('tenancy'); assert.equal(r.status, 200); assert.equal(r.body.ok, true);
  assert.equal(r.body.business.slug, 'aureo'); assert.equal(r.body.tables.length, TABLES.length);
  const saved = jar; jar = '';
  await api('login', 'POST', { username: 'barbero2', password: 'inicial-123' }); await api('password', 'PUT', { current: 'inicial-123', password: 'clave-b2' });
  assert.equal((await api('tenancy')).status, 403); jar = saved;
});

test('arrancar de nuevo sobre la misma base no duplica nada', async () => {
  const before = await q1("SELECT (SELECT COUNT(*) FROM businesses) b,(SELECT COUNT(*) FROM memberships) m,(SELECT COUNT(*) FROM business_settings) s");
  delete require.cache[require.resolve('../api/index.js')];
  const app2 = require('../api/index.js'), s2 = app2.listen(0); await new Promise(ok => s2.on('listening', ok));
  await fetch('http://127.0.0.1:' + s2.address().port + '/api/public/info'); s2.close();
  const after = await q1("SELECT (SELECT COUNT(*) FROM businesses) b,(SELECT COUNT(*) FROM memberships) m,(SELECT COUNT(*) FROM business_settings) s");
  assert.deepEqual({ ...after }, { ...before });
});
