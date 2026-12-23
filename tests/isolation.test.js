// Fase 2: aislamiento entre negocios. Se crea un segundo negocio de ensayo y se comprueba que ninguno ve ni cambia lo del otro.
// Base temporal local, nunca producción.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aureo-iso-'));
process.env.TURSO_DATABASE_URL = 'file:' + path.join(dir, 'test.db');
process.env.INIT_PASS = 'inicial-123';
process.env.SECRET = 'secreto-de-prueba';
process.env.EXPORT_KEY = 'llave-hoja';
delete process.env.VERCEL;
const { createClient } = require('@libsql/client');
const db = createClient({ url: process.env.TURSO_DATABASE_URL });
const q1 = async (sql, args = []) => (await db.execute({ sql, args })).rows[0];
const N = async (sql, args) => Number((await q1(sql, args)).n);

let srv, base;
const session = () => { let jar = ''; const s = async (p, method = 'GET', body) => {
  const r = await fetch(base + '/api/' + p, { method, headers: { 'Content-Type': 'application/json', Cookie: jar }, body: body && JSON.stringify(body) });
  const t = (r.headers.getSetCookie?.() || []).find(x => x.startsWith('t=')); if (t) jar = t.split(';')[0];
  const ct = r.headers.get('content-type') || ''; return { status: r.status, body: ct.includes('json') ? await r.json() : await r.text() };
}; s.login = async (u, p, nw) => { const r = await s('login', 'POST', { username: u, password: p }); if (nw) await s('password', 'PUT', { current: p, password: nw }); return r; }; return s; };
const listen = async () => { const app = require('../api/index.js'); srv = app.listen(0); await new Promise(ok => srv.on('listening', ok)); base = 'http://127.0.0.1:' + srv.address().port; };
const day = n => new Date(Date.now() - 5 * 36e5 + n * 864e5).toISOString().slice(0, 10);

const A1 = session(), A2 = session(), B2 = session(), B1 = session(); // admin y barbero de cada negocio
const ids = {};
before(async () => {
  await listen();
  await A1.login('admin1', 'inicial-123', 'clave-a1');
  const t1 = (await A1('users', 'POST', { name: 'Jefa Otra', username: 'jefa2', role: 'admin', active: true })).body.temp;
  const t2 = (await A1('users', 'POST', { name: 'Barbero Otra', username: 'barb2', role: 'barbero', active: true })).body.temp;
  ids.jefa2 = Number((await q1("SELECT id FROM users WHERE username='jefa2'")).id); ids.barb2 = Number((await q1("SELECT id FROM users WHERE username='barb2'")).id);
  ids.barb1 = Number((await q1("SELECT id FROM users WHERE username='barbero1'")).id);
  // Segundo negocio (en la fase 3 lo creará la página central). Mismos nombres de servicio que ÁUREO, a propósito.
  await db.batch([
    "INSERT INTO businesses(id,slug,name) VALUES(2,'otra','Otra Barbería')",
    { sql: "UPDATE memberships SET business_id=2,role='owner' WHERE user_id=?", args: [ids.jefa2] },
    { sql: 'UPDATE memberships SET business_id=2 WHERE user_id=?', args: [ids.barb2] },
    ...[0, 1, 2, 3, 4, 5, 6].map(d => ({ sql: 'INSERT INTO availability(business_id,barber_id,weekday,start,"end") VALUES(2,?,?,?,?)', args: [ids.barb2, d, '08:00', '20:00'] })),
    { sql: 'INSERT INTO business_settings(business_id,key,value) VALUES(2,?,?)', args: ['rent_weekly', '90000'] }], 'write');
  // Al arrancar con dos negocios se quitan los únicos globales (celular, nombre de servicio...)
  srv.close(); delete require.cache[require.resolve('../api/index.js')]; await listen();
  await db.batch(["INSERT INTO services(business_id,name,kind,price,duration) VALUES(2,'Corte clásico','corte',40000,45)", "INSERT INTO services(business_id,name,kind,price,duration) VALUES(2,'Barba','extra',5000,10)",
    "INSERT INTO products(business_id,name,price,cost) VALUES(2,'Cera',50000,10000)"], 'write');
  ids.svc2 = Number((await q1("SELECT id FROM services WHERE business_id=2 AND kind='corte'")).id); ids.prod2 = Number((await q1('SELECT id FROM products WHERE business_id=2')).id);
  ids.svc1 = Number((await q1("SELECT id FROM services WHERE business_id=1 AND kind='corte'")).id); ids.prod1 = Number((await q1('SELECT id FROM products WHERE business_id=1')).id);
  await A1.login('admin1', 'clave-a1'); await A2.login('jefa2', t1, 'clave-jefa2'); await B2.login('barb2', t2, 'clave-barb2'); await B1.login('barbero1', 'inicial-123', 'clave-b1');
  // Datos de cada negocio. El mismo cliente (mismo celular) va a los dos.
  assert.equal((await A1('cuts', 'POST', { service_id: ids.svc1, barber_id: ids.barb1, name: 'Ana', phone: '3001112222', consent: 1 })).status, 200);
  assert.equal((await A1('sales', 'POST', { product_id: ids.prod1, qty: 1, barber_id: ids.barb1 })).status, 200);
  assert.equal((await A2('cuts', 'POST', { service_id: ids.svc2, barber_id: ids.barb2, name: 'Ana Otra', phone: '3001112222', consent: 1 })).status, 200);
  assert.equal((await A2('sales', 'POST', { product_id: ids.prod2, qty: 2, barber_id: ids.barb2 })).status, 200);
  const pub = session(), s1 = (await pub(`public/slots?service=${ids.svc1}&date=${day(2)}`)).body.slots, s2 = (await pub(`public/slots?b=otra&service=${ids.svc2}&date=${day(2)}`)).body.slots;
  ids.tok1 = (await pub('public/book', 'POST', { service_id: ids.svc1, date: day(2), time: s1[0], name: 'Web Uno', phone: '3109990000', consent: 1 })).body.token;
  ids.tok2 = (await pub('public/book', 'POST', { b: 'otra', service_id: ids.svc2, date: day(2), time: s2[0], name: 'Web Dos', phone: '3109990000', consent: 1 })).body.token;
  assert.ok(ids.tok1 && ids.tok2, 'reservas creadas');
  ids.ap1 = Number((await q1('SELECT id FROM appointments WHERE token=?', [ids.tok1])).id); ids.ap2 = Number((await q1('SELECT id FROM appointments WHERE token=?', [ids.tok2])).id);
  await A1('timeoff', 'POST', { date: day(6), note: 'Festivo ÁUREO' }); await A2('timeoff', 'POST', { date: day(7), note: 'Festivo Otra' });
  ids.cut1 = Number((await q1('SELECT id FROM cuts WHERE business_id=1')).id); ids.sale1 = Number((await q1('SELECT id FROM sales WHERE business_id=1')).id);
  ids.cl1 = Number((await q1('SELECT id FROM clients WHERE business_id=1 AND phone=?', ['573001112222'])).id);
  ids.off1 = Number((await q1('SELECT id FROM timeoff WHERE business_id=1')).id);
});
after(() => { srv.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('1. con dos negocios, el mismo celular y el mismo servicio existen en ambos; las tablas anteriores quedan guardadas', async () => {
  assert.equal(await N("SELECT COUNT(*) n FROM clients WHERE phone='573001112222'"), 2);
  assert.equal(await N("SELECT COUNT(*) n FROM services WHERE name='Corte clásico'"), 2);
  for (const t of ['clients', 'services', 'products', 'payouts']) assert.ok(await q1("SELECT 1 x FROM sqlite_master WHERE name=?", ['_old_' + t]), '_old_' + t);
  assert.equal(await N("SELECT COUNT(*) n FROM _old_services"), 5, 'la copia anterior conserva los 5 servicios de ÁUREO');
});

test('2. catálogo y equipo: cada negocio ve solo lo suyo', async () => {
  const c1 = (await A1('catalog')).body, c2 = (await A2('catalog')).body;
  assert.ok(c1.services.every(s => s.business_id == 1) && c2.services.every(s => s.business_id == 2));
  assert.deepEqual(c2.barbers.map(b => b.id), [ids.barb2]); assert.ok(!c1.barbers.some(b => b.id == ids.barb2));
  const u2 = (await A2('users')).body.map(u => u.username).sort(); assert.deepEqual(u2, ['barb2', 'jefa2']);
  assert.ok(!(await A1('users')).body.some(u => u.username == 'jefa2'));
});

test('3. día, reportes y liquidación no mezclan dinero entre negocios', async () => {
  const d2 = (await A2('day?date=' + day(0))).body, d1 = (await A1('day?date=' + day(0))).body;
  assert.deepEqual(d2.cuts.map(c => c.price), [40000]); assert.ok(d1.cuts.every(c => c.price != 40000));
  assert.equal(d2.wk.cur, 40000 + 100000);
  const st2 = (await A2(`stats?from=${day(-1)}&to=${day(0)}`)).body; assert.deepEqual(st2.per.map(p => p.id), [ids.barb2]); assert.equal(st2.per[0].cut_rev + st2.per[0].sales_rev, 140000);
  const wk2 = (await A2('week?start=' + day(0))).body; assert.equal(wk2.rent, 90000); assert.deepEqual(wk2.rows.map(r => r.id), [ids.barb2]);
  assert.notEqual((await A1('week?start=' + day(0))).body.rent, 90000);
});

test('4. clientes: listas separadas; la ficha y el borrado de un cliente ajeno no funcionan', async () => {
  const l2 = (await A2('clients')).body; assert.ok(l2.length >= 2 && l2.every(c => c.business_id == 2));
  assert.equal((await A2('clients/' + ids.cl1)).status, 404);
  assert.equal((await A2('clients/' + ids.cl1, 'DELETE')).status, 404);
  assert.ok(await q1('SELECT 1 x FROM clients WHERE id=?', [ids.cl1]), 'el cliente de ÁUREO sigue ahí');
});

test('5. registrar con barbero, servicio o producto de otro negocio se rechaza', async () => {
  assert.equal((await A2('cuts', 'POST', { service_id: ids.svc2, barber_id: ids.barb1 })).status, 400);
  assert.equal((await A2('cuts', 'POST', { service_id: ids.svc1, barber_id: ids.barb2 })).status, 400);
  assert.equal((await A2('sales', 'POST', { product_id: ids.prod1, barber_id: ids.barb2 })).status, 400);
  assert.equal((await A2('sales', 'POST', { product_id: ids.prod2, barber_id: ids.barb1 })).status, 400);
  assert.equal((await A2('cuts', 'POST', { service_id: ids.svc2, barber_id: ids.barb2, appt_id: ids.ap1 })).status, 400, 'no puede atender una cita ajena');
});

test('6. no se pueden deshacer cortes o ventas de otro negocio', async () => {
  assert.equal((await A2('cuts/' + ids.cut1, 'DELETE')).status, 403);
  assert.equal((await A2('sales/' + ids.sale1, 'DELETE')).status, 403);
  assert.ok(await q1('SELECT 1 x FROM cuts WHERE id=?', [ids.cut1])); assert.ok(await q1('SELECT 1 x FROM sales WHERE id=?', [ids.sale1]));
});

test('7. agenda: cada negocio ve sus citas y no puede cambiar ni cancelar las ajenas', async () => {
  const a2 = (await A2('appointments?from=' + day(0))).body; assert.deepEqual(a2.map(a => a.id), [ids.ap2]);
  assert.ok(!(await A1('appointments?from=' + day(0))).body.some(a => a.id == ids.ap2));
  assert.equal((await A2('appointments/' + ids.ap1, 'PUT', { status: 'no_vino' })).body.ok, 0);
  await A2('appointments/' + ids.ap1, 'DELETE');
  assert.equal((await q1('SELECT status FROM appointments WHERE id=?', [ids.ap1])).status, 'pendiente');
  assert.equal((await A2('appointments', 'POST', { barber_id: ids.barb1, service_id: ids.svc2, date: day(3), time: '10:00' })).status, 400);
  assert.ok(!(await B2('day?date=' + day(2))).body.appts.some(a => a.id == ids.ap1));
});

test('8. ausencias y horarios: separados y sin tocar los del otro negocio', async () => {
  assert.deepEqual((await A2('timeoff')).body.map(t => t.note), ['Festivo Otra']);
  assert.equal((await A2('timeoff/' + ids.off1, 'DELETE')).body.ok, 0);
  assert.equal((await A2('timeoff', 'POST', { date: day(8), barber_id: ids.barb1 })).status, 400);
  assert.ok((await A2('availability')).body.every(a => a.barber_id == ids.barb2));
  assert.equal((await A2('availability', 'PUT', { barber_id: ids.barb1, rows: [] })).status, 400);
  assert.ok(await N('SELECT COUNT(*) n FROM availability WHERE barber_id=?', [ids.barb1]) > 0, 'el horario de ÁUREO sigue intacto');
  assert.equal((await A2('lunch', 'PUT', { barber_id: ids.barb1, lunch: '12:00' })).status, 400);
});

test('9. ajustes y pagos semanales: cada negocio los suyos', async () => {
  await A2('settings', 'PUT', { rent_weekly: 95000, biz_name: 'Otra Barbería', models: [{ id: ids.barb1, model: 'split' }] });
  assert.equal((await A2('settings')).body.rent_weekly, 95000); assert.notEqual((await A1('settings')).body.rent_weekly, 95000);
  assert.equal((await q1('SELECT model FROM memberships WHERE user_id=? AND business_id=1', [ids.barb1])).model, 'silla', 'no cambia el modelo de un barbero ajeno');
  assert.deepEqual((await A2('settings')).body.models.map(m => m.id), [ids.barb2]);
  assert.equal((await A2('payouts', 'POST', { barber_id: ids.barb1, week: day(0), amount: 1 })).status, 400);
  assert.equal((await A2('payouts', 'POST', { barber_id: ids.barb2, week: day(0), amount: 70000 })).status, 200);
  assert.equal((await A1('payouts', 'POST', { barber_id: ids.barb1, week: day(0), amount: 50000 })).status, 200);
  assert.equal(await N('SELECT COUNT(*) n FROM payouts'), 2);
  assert.ok(!(await A1('week?start=' + day(0))).body.rows.some(r => r.paid?.amount == 70000));
});

test('10. equipo: no se puede editar, desactivar ni cambiar la clave de alguien de otro negocio', async () => {
  assert.equal((await A2('users', 'POST', { id: ids.barb1, name: 'X', username: 'barbero1', role: 'barbero', active: false })).status, 404);
  assert.equal((await A2('users', 'POST', { id: ids.barb1, name: 'X', username: 'barbero1', role: 'barbero', active: true, password: 'robada123' })).status, 404);
  assert.equal((await B1('me')).status, 200, 'la sesión del barbero de ÁUREO sigue abierta');
  assert.equal((await A2('users', 'POST', { name: 'Nuevo', username: 'nuevo2', role: 'barbero', active: true })).status, 200);
  assert.equal((await q1("SELECT m.business_id b FROM memberships m JOIN users u ON u.id=m.user_id WHERE u.username='nuevo2'")).b, 2, 'quien crea la dueña queda en su negocio');
});

test('11. exportaciones: cada administrador descarga solo su negocio; la llave de la hoja es de ÁUREO', async () => {
  const e2 = (await A2('export/cuts.csv')).body, e1 = (await A1('export/cuts.csv')).body;
  assert.match(e2, /Ana Otra/); assert.doesNotMatch(e2, /"Ana"/); assert.doesNotMatch(e1, /Ana Otra/);
  const ek = await (await fetch(base + '/api/export/clients.csv?key=llave-hoja')).text(); assert.doesNotMatch(ek, /Ana Otra/); assert.match(ek, /Ana/);
});

test('12. reserva pública: cada enlace lleva a su negocio; un servicio ajeno o un negocio inexistente no sirven', async () => {
  const pub = session(), i2 = (await pub('public/info?b=otra')).body, i1 = (await pub('public/info')).body;
  assert.deepEqual(i2.services.map(s => s.price), [40000]); assert.ok(i2.barbers.some(b => b.id == ids.barb2) && !i2.barbers.some(b => b.id == ids.barb1));
  for (const b of i2.barbers) assert.equal((await q1('SELECT business_id b FROM memberships WHERE user_id=?', [b.id])).b, 2); assert.equal(i2.slug, 'otra');
  assert.ok(!i1.barbers.some(b => b.id == ids.barb2)); assert.equal(i1.slug, 'aureo');
  assert.equal((await pub('public/info?b=no-existe')).status, 404);
  assert.deepEqual((await pub(`public/slots?b=otra&service=${ids.svc1}&date=${day(3)}`)).body.slots, []);
  assert.equal((await pub('public/book', 'POST', { b: 'otra', service_id: ids.svc1, date: day(3), time: '10:00', name: 'Cruzado', phone: '3201234567', consent: 1 })).status, 400);
  assert.equal((await q1('SELECT business_id b FROM appointments WHERE token=?', [ids.tok2])).b, 2);
  assert.equal((await q1('SELECT c.business_id b FROM appointments a JOIN clients c ON c.id=a.client_id WHERE a.token=?', [ids.tok2])).b, 2, 'el cliente de la reserva queda en su negocio');
  const ap = (await pub('public/appt?t=' + ids.tok2)).body; assert.equal(ap.slug, 'otra'); assert.equal(ap.bizName, 'Otra Barbería');
});

test('13. copia completa y verificación: ningún negocio descarga la copia completa; la verificación muestra cada negocio por separado', async () => {
  assert.equal((await A2('backup')).status, 404); assert.equal((await A1('backup')).status, 404); // la copia completa está en la página central
  const t2 = (await A2('tenancy')).body; assert.equal(t2.ok, true); assert.equal(t2.business.slug, 'otra'); assert.equal(t2.owner, 'Jefa Otra');
  assert.equal(t2.tables.find(t => t.t == 'cuts').rows, 1);
  const t1 = (await A1('tenancy')).body; assert.equal(t1.business.slug, 'aureo'); assert.equal(t1.businesses, 2);
});

test('14. calendario del administrador: solo las citas de su negocio', async () => {
  const s = (await A2('sync')).body, ics = await (await fetch(s.cal)).text();
  assert.match(ics, /Web Dos/); assert.doesNotMatch(ics, /Web Uno/); assert.match(ics, /X-WR-CALNAME:Otra Barbería/);
});

test('15. un barbero no ve datos de otro negocio aunque cambie los parámetros', async () => {
  const d = (await B2('day?date=' + day(0))).body; assert.ok(d.cuts.every(c => c.bid == ids.barb2));
  assert.equal((await B2('clients')).status, 403);
  assert.ok((await B2('timeoff')).body.every(t => t.note != 'Festivo ÁUREO'));
  assert.ok((await B2('catalog')).body.barbers.every(b => b.id == ids.barb2));
});

test('16. quitar el acceso a un negocio cierra la sesión de esa persona', async () => {
  assert.equal((await A2('users', 'POST', { id: ids.barb2, name: 'Barbero Otra', username: 'barb2', role: 'barbero', active: false })).status, 200);
  assert.equal((await B2('me')).status, 401);
  assert.equal((await session().login('barb2', 'clave-barb2')).status, 401);
});
