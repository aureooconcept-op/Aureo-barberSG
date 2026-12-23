// Página central de la plataforma (superadmin). Base temporal local, nunca producción.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aureo-plat-'));
process.env.TURSO_DATABASE_URL = 'file:' + path.join(dir, 'test.db');
process.env.INIT_PASS = 'inicial-123';
process.env.SECRET = 'secreto-de-prueba';
process.env.SUPERADMIN_USER = 'duena.plataforma';
process.env.SUPERADMIN_PASS = 'clave-inicial-plataforma';
delete process.env.VERCEL;
const app = require('../api/index.js');
const { createClient } = require('@libsql/client');
const db = createClient({ url: process.env.TURSO_DATABASE_URL });
const q1 = async (sql, args = []) => (await db.execute({ sql, args })).rows[0];
const N = async (sql, args) => Number((await q1(sql, args)).n);

let srv, base;
// prefix: 'platform/' para la página central, '' para el panel de los negocios
const session = (prefix = '') => { let jar = []; const s = async (p, method = 'GET', body) => {
  const r = await fetch(base + '/api/' + prefix + p, { method, headers: { 'Content-Type': 'application/json', Cookie: jar.join('; ') }, body: body && JSON.stringify(body) });
  for (const c of r.headers.getSetCookie?.() || []) { const kv = c.split(';')[0], k = kv.split('=')[0]; jar = jar.filter(x => !x.startsWith(k + '=')); if (!/Max-Age=0/.test(c)) jar.push(kv); }
  const ct = r.headers.get('content-type') || ''; return { status: r.status, headers: r.headers, body: ct.includes('json') ? await r.json() : await r.text() };
}; s.jar = () => jar.join('; '); s.set = j => { jar = j.split('; ').filter(Boolean); }; return s; };
const day = n => new Date(Date.now() - 5 * 36e5 + n * 864e5).toISOString().slice(0, 10);
const P = session('platform/'), aureo = session();
const NEW = {
  name: 'Barbería Norte', slug: 'barberia-norte', status: 'prueba', contact: '3005550000', notes: 'Ensayo',
  owner: { name: 'Laura Norte', username: 'laura.norte', email: 'laura@example.com' },
  services: [{ name: 'Corte clásico', price: 35000, duration: 40 }, { name: 'Fade', price: 40000, duration: 45 }],
  extras: { Barba: { on: true, price: 15000, duration: 20 }, Mascarilla: { on: false } },
  products: [{ name: 'Cera', price: 30000, cost: 12000 }],
  staff: [{ name: 'Pedro Norte', username: 'pedro.norte', model: 'split', days: [1, 2, 3, 4, 5, 6, 0], start: '08:00', end: '18:00', lunch: '12:00' }],
  settings: { rent_weekly: 150000, split_pct: 55, horizon_days: 10, biz_addr: 'Calle 10 #20-30', biz_phone: '3005550000' }
};
let made;
before(async () => {
  srv = app.listen(0); await new Promise(ok => srv.on('listening', ok)); base = 'http://127.0.0.1:' + srv.address().port;
  await aureo('login', 'POST', { username: 'admin1', password: 'inicial-123' }); await aureo('password', 'PUT', { current: 'inicial-123', password: 'clave-aureo-1' });
});
after(() => { srv.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('1. la cuenta de superadmin existe aparte: no es de ningún negocio ni entra por el panel de los negocios', async () => {
  await P('me'); // crea la cuenta la primera vez
  const u = await q1("SELECT id,is_superadmin,must_change FROM users WHERE username='duena.plataforma'");
  assert.equal(u.is_superadmin, 1); assert.equal(u.must_change, 1);
  assert.equal(await N('SELECT COUNT(*) n FROM memberships WHERE user_id=?', [u.id]), 0);
  assert.equal((await session()('login', 'POST', { username: 'duena.plataforma', password: 'clave-inicial-plataforma' })).status, 401);
  assert.equal((await session('platform/')('businesses')).status, 401);
  const r = await fetch(base + '/api/platform/businesses', { headers: { Cookie: aureo.jar() } }); assert.equal(r.status, 401, 'una sesión de ÁUREO no abre la página central');
  assert.equal((await session('platform/')('login', 'POST', { username: 'admin1', password: 'clave-aureo-1' })).status, 401, 'un administrador de negocio no entra a la central');
});

test('2. primer ingreso: obliga a crear una clave larga antes de cualquier otra cosa', async () => {
  assert.equal((await P('login', 'POST', { username: 'duena.plataforma', password: 'clave-inicial-plataforma' })).body.must_change, 1);
  assert.equal((await P('businesses')).status, 403);
  assert.equal((await P('password', 'PUT', { current: 'clave-inicial-plataforma', password: 'corta' })).status, 400);
  assert.equal((await P('password', 'PUT', { current: 'clave-inicial-plataforma', password: 'una-clave-muy-larga-1' })).status, 200);
  const l = (await P('businesses')).body; assert.equal(l.list.length, 1); assert.equal(l.list[0].slug, 'aureo'); assert.equal(l.relaxed, false);
});

test('3. validaciones: enlace inválido o reservado, usuario ya usado; nada queda a medias', async () => {
  assert.equal((await P('businesses', 'POST', { ...NEW, slug: 'Con Espacios' })).status, 400);
  assert.equal((await P('businesses', 'POST', { ...NEW, slug: 'plataforma' })).status, 400);
  assert.equal((await P('businesses', 'POST', { ...NEW, slug: 'aureo' })).status, 400);
  const r = await P('businesses', 'POST', { ...NEW, owner: { name: 'X', username: 'admin1' } }); assert.equal(r.status, 400); assert.match(r.body.error, /admin1/);
  assert.equal((await P('businesses', 'POST', { ...NEW, services: [] })).status, 400);
  assert.equal(await N('SELECT COUNT(*) n FROM businesses'), 1);
  assert.equal(await N("SELECT COUNT(*) n FROM users WHERE username IN ('laura.norte','pedro.norte')"), 0);
});

test('4. el primer negocio exige la copia de seguridad; luego se crea a la medida en una sola operación', async () => {
  const r0 = await P('businesses', 'POST', NEW); assert.equal(r0.status, 409); assert.equal(r0.body.need_backup, 1);
  const r = await P('businesses', 'POST', { ...NEW, backup_ok: true }); assert.equal(r.status, 200, JSON.stringify(r.body)); made = r.body;
  const b = made.business.id; assert.equal(made.business.status, 'prueba');
  assert.deepEqual(made.people.map(p => [p.username, p.role]), [['laura.norte', 'owner'], ['pedro.norte', 'staff']]);
  assert.ok(made.people.every(p => p.temp && p.temp.length == 10));
  assert.ok(await q1("SELECT 1 x FROM sqlite_master WHERE name='_old_clients'"));
  assert.deepEqual((await db.execute({ sql: "SELECT name,kind,price,duration FROM services WHERE business_id=? ORDER BY id", args: [b] })).rows.map(x => [x.name, x.kind, x.price, x.duration]),
    [['Corte clásico', 'corte', 35000, 40], ['Fade', 'corte', 40000, 45], ['Barba', 'extra', 15000, 20]]);
  assert.equal(await N('SELECT COUNT(*) n FROM products WHERE business_id=?', [b]), 1);
  assert.equal(await N('SELECT COUNT(*) n FROM availability a JOIN users u ON u.id=a.barber_id WHERE a.business_id=? AND u.username=?', [b, 'pedro.norte']), 7);
  assert.equal((await q1("SELECT m.model,m.lunch FROM memberships m JOIN users u ON u.id=m.user_id WHERE u.username='pedro.norte'")).model, 'split');
  assert.equal((await q1("SELECT value FROM business_settings WHERE business_id=? AND key='biz_name'", [b])).value, 'Barbería Norte');
  assert.equal(Number((await q1("SELECT value FROM business_settings WHERE business_id=? AND key='split_pct'", [b])).value), 55);
  assert.equal(await N("SELECT COUNT(*) n FROM services WHERE business_id=1 AND name='Corte clásico'"), 1, 'ÁUREO conserva su servicio con el mismo nombre');
  assert.equal((await P('businesses', 'POST', { ...NEW, backup_ok: true, owner: { name: 'Y', username: 'otra.persona' }, staff: [] })).status, 400, 'el enlace ya existe');
});

test('5. el dueño entra con su clave temporal, crea la suya y ve su negocio con lo que pidió', async () => {
  const o = session(), t = made.people[0].temp;
  assert.equal((await o('login', 'POST', { username: 'laura.norte', password: t })).status, 200);
  assert.equal((await o('day')).status, 403, 'primero cambia la clave');
  await o('password', 'PUT', { current: t, password: 'clave-laura-1' });
  const bt = (await o('boot')).body; assert.equal(bt.biz.slug, 'barberia-norte'); assert.equal(bt.u.owner, 1);
  assert.deepEqual(bt.services.filter(s => s.kind == 'corte').map(s => s.name), ['Corte clásico', 'Fade']);
  assert.deepEqual(bt.barbers.map(b => b.name), ['Pedro Norte']);
  assert.equal((await o('settings')).body.rent_weekly, 150000);
  assert.ok(!(await o('clients')).body.length, 'empieza sin clientes de ÁUREO');
});

test('6. su página de reservas funciona con su enlace, sus precios y sus horarios', async () => {
  const pub = session(), i = (await pub('public/info?b=barberia-norte')).body;
  assert.equal(i.biz.name, 'Barbería Norte'); assert.deepEqual(i.services.map(s => s.price), [35000, 40000]); assert.equal(i.extras.Barba, 15000); assert.equal(i.days, 10);
  const svc = i.services[0].id, s = (await pub(`public/slots?b=barberia-norte&service=${svc}&date=${day(1)}`)).body.slots;
  assert.ok(s.length && s[0] >= '08:00' && !s.includes('12:00'), 'respeta el horario y el almuerzo');
  const k = await pub('public/book', 'POST', { b: 'barberia-norte', service_id: svc, date: day(1), time: s[0], name: 'Cliente Norte', phone: '3001112222', consent: 1 });
  assert.equal(k.status, 200); assert.equal(k.body.barber, 'Pedro Norte');
  assert.equal((await q1('SELECT business_id b FROM appointments WHERE token=?', [k.body.token])).b, made.business.id);
  const tf = await fetch(base + '/b/barberia-norte'); assert.equal(tf.status, 200); assert.match(await tf.text(), /<!doctype html>/i);
  assert.match(await (await fetch(base + '/plataforma')).text(), /Página central/);
});

test('7. soporte: el superadmin ve el panel del negocio sin poder cambiar nada', async () => {
  const r = await P('businesses/' + made.business.id + '/support', 'POST'); assert.equal(r.status, 200); assert.equal(r.body.url, '/b/barberia-norte');
  const sup = session(); sup.set((r.headers.getSetCookie() || []).map(c => c.split(';')[0]).join('; '));
  const bt = await sup('boot'); assert.equal(bt.status, 200); assert.equal(bt.body.u.ro, 1); assert.equal(bt.body.biz.slug, 'barberia-norte'); assert.match(bt.body.u.name, /^Soporte/);
  assert.equal((await sup('day')).status, 200); assert.equal((await sup('appointments?from=' + day(0))).body.length, 1);
  const svc = bt.body.services[0].id;
  assert.equal((await sup('cuts', 'POST', { service_id: svc })).status, 403);
  assert.equal((await sup('settings', 'PUT', { rent_weekly: 1 })).status, 403);
  assert.equal((await sup('users', 'POST', { name: 'Intruso', username: 'intruso', role: 'admin', active: true })).status, 403);
  assert.equal((await sup('sync')).status, 403);
  const tc = sup.jar().split('; ').find(c => c.startsWith('t=')), forged = tc.replace(/\.([0-9a-f]{64})$/, '.' + '0'.repeat(64)); assert.notEqual(forged, tc);
  const f = session(); f.set(forged); assert.equal((await f('boot')).status, 401, 'firma falsa');
  const other = tc.replace(/^t=s\.(\d+)\.(\d+)\./, (m, u) => `t=s.${u}.1.`); assert.notEqual(other, tc); const o2 = session(); o2.set(other);
  assert.equal((await o2('boot')).status, 401, 'no se puede cambiar el negocio dentro de la cookie');
  assert.equal(await N("SELECT COUNT(*) n FROM audit_log WHERE action='soporte'"), 1);
});

test('8. suspender cierra su acceso y su página de reservas; reactivar los devuelve', async () => {
  const o = session(); await o('login', 'POST', { username: 'laura.norte', password: 'clave-laura-1' }); assert.equal((await o('day')).status, 200);
  await P('businesses/' + made.business.id, 'PUT', { status: 'suspendido' });
  assert.equal((await o('day')).status, 401);
  assert.equal((await session()('public/info?b=barberia-norte')).status, 404);
  assert.equal((await session()('login', 'POST', { username: 'laura.norte', password: 'clave-laura-1' })).status, 401);
  assert.equal((await P('businesses/' + made.business.id + '/support', 'POST')).status, 409);
  assert.equal((await aureo('day')).status, 200, 'ÁUREO sigue funcionando');
  await P('businesses/' + made.business.id, 'PUT', { status: 'activo' });
  assert.equal((await session()('public/info?b=barberia-norte')).status, 200);
  assert.equal((await session()('login', 'POST', { username: 'laura.norte', password: 'clave-laura-1' })).status, 200);
  assert.ok(await N('SELECT COUNT(*) n FROM appointments WHERE business_id=?', [made.business.id]) == 1, 'suspender no borra nada');
});

test('9. nueva clave para el dueño: cierra sus sesiones y le pide crear la suya', async () => {
  const o = session(); await o('login', 'POST', { username: 'laura.norte', password: 'clave-laura-1' });
  const r = await P('businesses/' + made.business.id + '/owner-reset', 'POST'); assert.equal(r.status, 200); assert.equal(r.body.username, 'laura.norte');
  assert.equal((await o('day')).status, 401);
  const n = session(); assert.equal((await n('login', 'POST', { username: 'laura.norte', password: r.body.temp })).status, 200); assert.equal((await n('day')).status, 403);
});

test('10. copia completa desde la central: incluye todos los negocios y se restaura igual', async () => {
  const r = await fetch(base + '/api/platform/backup', { headers: { Cookie: P.jar() } });
  assert.equal(r.status, 200); assert.match(r.headers.get('content-disposition'), /plataforma-respaldo-\d{4}-\d\d-\d\d\.sql/);
  const sql = await r.text(), counts = JSON.parse(r.headers.get('x-backup-rows'));
  assert.match(sql, /Barbería Norte/); assert.ok(counts.businesses == 2 && counts._old_clients >= 0);
  const db2 = createClient({ url: 'file:' + path.join(dir, 'restaurada.db') }); await db2.executeMultiple(sql);
  for (const [t, n] of Object.entries(counts)) assert.equal(Number((await db2.execute(`SELECT COUNT(*) n FROM "${t}"`)).rows[0].n), n, t);
  db2.close();
  assert.equal((await fetch(base + '/api/platform/backup', { headers: { Cookie: aureo.jar() } })).status, 401);
});

test('11. todo queda en el registro de la plataforma', async () => {
  const acts = (await P('audit')).body.map(a => a.action);
  for (const a of ['superadmin_creado', 'ingreso', 'cambio_clave', 'unicos_por_negocio', 'negocio_creado', 'soporte', 'estado_suspendido', 'estado_activo', 'clave_dueno', 'copia_descargada']) assert.ok(acts.includes(a), a);
  const l = (await P('businesses')).body; assert.equal(l.relaxed, true);
  const n = l.list.find(z => z.slug == 'barberia-norte'); assert.equal(n.owner, 'Laura Norte'); assert.equal(n.staff, 1); assert.equal(n.appts, 1);
});

test('12. cerrar sesión en la central, y cambiar su clave invalida las sesiones de soporte abiertas', async () => {
  const r = await P('businesses/' + made.business.id + '/support', 'POST'); const sup = session(); sup.set((r.headers.getSetCookie() || []).map(c => c.split(';')[0]).join('; '));
  assert.equal((await sup('boot')).status, 200);
  await P('password', 'PUT', { current: 'una-clave-muy-larga-1', password: 'otra-clave-muy-larga-2' });
  assert.equal((await sup('boot')).status, 401);
  await P('logout', 'POST'); assert.equal((await P('businesses')).status, 401);
});
