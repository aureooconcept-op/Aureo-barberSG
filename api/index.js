const express = require('express'), { createClient } = require('@libsql/client'), cr = require('crypto');
const SECRET = process.env.SECRET || (process.env.VERCEL ? null : 'dev-secret'), KEY = process.env.EXPORT_KEY || '';
if (!SECRET) throw new Error('Falta la variable de entorno SECRET');
const db = createClient({ url: process.env.TURSO_DATABASE_URL || 'file:local.db', authToken: process.env.TURSO_AUTH_TOKEN });
const Q = async (sql, args = []) => (await db.execute({ sql, args })).rows.map(r => ({ ...r }));
const one = async (...a) => (await Q(...a))[0];
const NOW = "(datetime('now','-5 hours'))"; // hora Colombia (UTC-5)

const hash = (p, s = cr.randomBytes(8).toString('hex')) => s + ':' + cr.scryptSync(p, s, 32).toString('hex');
const sig = b => cr.createHmac('sha256', SECRET).update(b).digest('hex');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,name TEXT,username TEXT UNIQUE,pass TEXT,role TEXT CHECK(role IN('admin','barbero')),active INT DEFAULT 1)`,
  `CREATE TABLE IF NOT EXISTS services(id INTEGER PRIMARY KEY,name TEXT UNIQUE,kind TEXT CHECK(kind IN('corte','extra')),price REAL,active INT DEFAULT 1)`,
  `CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY,name TEXT UNIQUE,price REAL,active INT DEFAULT 1)`,
  `CREATE TABLE IF NOT EXISTS clients(id INTEGER PRIMARY KEY,name TEXT,phone TEXT UNIQUE,cycle_days INT DEFAULT 21,created_at TEXT DEFAULT ${NOW})`,
  `CREATE TABLE IF NOT EXISTS cuts(id INTEGER PRIMARY KEY,barber_id INT REFERENCES users,client_id INT REFERENCES clients,service_id INT REFERENCES services,beard INT,mask INT,price REAL,created_at TEXT DEFAULT ${NOW})`,
  `CREATE TABLE IF NOT EXISTS sales(id INTEGER PRIMARY KEY,barber_id INT REFERENCES users,product_id INT REFERENCES products,qty INT,unit_price REAL,total REAL,created_at TEXT DEFAULT ${NOW})`,
  `CREATE TABLE IF NOT EXISTS availability(id INTEGER PRIMARY KEY,barber_id INT REFERENCES users,weekday INT,start TEXT,"end" TEXT)`,
  `CREATE TABLE IF NOT EXISTS appointments(id INTEGER PRIMARY KEY,barber_id INT REFERENCES users,client_id INT REFERENCES clients,starts_at TEXT,notes TEXT,status TEXT DEFAULT 'pendiente')`,
  `CREATE INDEX IF NOT EXISTS i_cuts ON cuts(created_at,barber_id)`,
  `CREATE INDEX IF NOT EXISTS i_sales ON sales(created_at,barber_id)`
];
// Estructura actual de la base en UNA sola consulta (tablas → columnas, e índices): arranques en frío más rápidos
const schema = async () => {
  const m = new Map();
  for (const x of await Q("SELECT m.type,m.name t,p.name c FROM sqlite_master m LEFT JOIN pragma_table_info(m.name) p WHERE m.type IN('table','index')"))
    (m.get(x.t) || m.set(x.t, new Set()).get(x.t)).add(x.c);
  return m;
};
// Crea tablas y datos iniciales solo la primera vez (TODO editable desde la app)
const init = async () => {
  await db.batch(SCHEMA, 'write');
  const u = (n, un, role) => ({ sql: 'INSERT INTO users(name,username,pass,role) VALUES(?,?,?,?)', args: [n, un, hash('cambiar123'), role] });
  await db.batch([u('Admin 1', 'admin1', 'admin'), u('Admin 2', 'admin2', 'admin'), ...[1, 2, 3, 4, 5].map(i => u('Barbero ' + i, 'barbero' + i, 'barbero'))], 'write');
  const bs = await Q("SELECT id FROM users WHERE role='barbero'");
  await db.batch([
    ...bs.flatMap(b => [1, 2, 3, 4, 5, 6].map(d => ({ sql: 'INSERT INTO availability(barber_id,weekday,start,"end") VALUES(?,?,?,?)', args: [b.id, d, '09:00', '19:00'] }))),
    ...[['Corte clásico', 'corte', 25000], ['Degradado', 'corte', 30000], ['Corte niño', 'corte', 20000], ['Barba', 'extra', 12000], ['Mascarilla', 'extra', 10000]]
      .map(x => ({ sql: 'INSERT INTO services(name,kind,price) VALUES(?,?,?)', args: x })),
    ...[['Cera', 28000], ['Aceite de barba', 35000], ['Shampoo', 22000]].map(x => ({ sql: 'INSERT INTO products(name,price) VALUES(?,?)', args: x }))
  ], 'write');
};
const migrate = async S => {
  const has = (t, c) => !!S.get(t)?.has(c), st = [];
  if (!(await has('products', 'cost'))) st.push('ALTER TABLE products ADD COLUMN cost REAL DEFAULT 0', "UPDATE products SET cost=CASE name WHEN 'Cera' THEN 16000 WHEN 'Aceite de barba' THEN 20000 WHEN 'Shampoo' THEN 13000 ELSE 0 END");
  if (!(await has('sales', 'unit_cost'))) st.push('ALTER TABLE sales ADD COLUMN unit_cost REAL DEFAULT 0');
  if (!(await has('users', 'model'))) st.push("ALTER TABLE users ADD COLUMN model TEXT DEFAULT 'silla'");
  if (!(await has('appointments', 'dur'))) st.push('ALTER TABLE appointments ADD COLUMN dur INT');
  if (!(await has('services', 'duration'))) st.push('ALTER TABLE services ADD COLUMN duration INT', "UPDATE services SET duration=CASE WHEN kind='extra' THEN CASE name WHEN 'Barba' THEN 15 ELSE 10 END ELSE 30 END");
  if (!(await has('users', 'lunch'))) st.push('ALTER TABLE users ADD COLUMN lunch TEXT');
  if (!(await has('clients', 'consent_at'))) st.push('ALTER TABLE clients ADD COLUMN consent_at TEXT', 'ALTER TABLE clients ADD COLUMN consent_v INT');
  if (!(await has('appointments', 'token'))) st.push('ALTER TABLE appointments ADD COLUMN token TEXT', "UPDATE appointments SET token=lower(hex(randomblob(12)))", 'CREATE UNIQUE INDEX IF NOT EXISTS i_tok ON appointments(token)');
  if (!has('appointments', 'svc')) st.push('ALTER TABLE appointments ADD COLUMN svc INT', 'ALTER TABLE appointments ADD COLUMN beard INT DEFAULT 0', 'ALTER TABLE appointments ADD COLUMN mask INT DEFAULT 0');
  if (!has('cuts', 'appt_id')) st.push('ALTER TABLE cuts ADD COLUMN appt_id INT');
  if (!has('users', 'must_change')) st.push('ALTER TABLE users ADD COLUMN must_change INT DEFAULT 0');
  if (!has('cuts', 'pay')) st.push("ALTER TABLE cuts ADD COLUMN pay TEXT DEFAULT 'efectivo'", "ALTER TABLE sales ADD COLUMN pay TEXT DEFAULT 'efectivo'");
  if (!S.has('timeoff')) st.push('CREATE TABLE IF NOT EXISTS timeoff(id INTEGER PRIMARY KEY,barber_id INT,date TEXT,start TEXT,"end" TEXT,note TEXT,by INT)', 'CREATE INDEX IF NOT EXISTS i_off ON timeoff(date)');
  if (!S.has('payouts')) st.push('CREATE TABLE IF NOT EXISTS payouts(id INTEGER PRIMARY KEY,barber_id INT,week TEXT,amount REAL,paid_at TEXT,by INT,UNIQUE(barber_id,week))');
  if (!S.has('settings')) st.push('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT)');
  // Índices para las consultas frecuentes (semana por barbero, clientes, agenda)
  for (const [n, d] of [['i_cuts_b', 'cuts(barber_id,created_at)'], ['i_cuts_c', 'cuts(client_id)'], ['i_sales_b', 'sales(barber_id,created_at)'], ['i_ap', 'appointments(barber_id,starts_at)'], ['i_ap_c', 'appointments(client_id)']])
    if (!S.has(n)) st.push(`CREATE INDEX IF NOT EXISTS ${n} ON ${d}`);
  if (st.length) await db.batch(st, 'write');
};
const boot = async () => {
  let S = await schema();
  if (!S.has('users')) { await init(); S = await schema(); }
  await migrate(S).catch(e => { if (!/duplicate/i.test(e.message)) throw e; });
};
let ready = boot();
const isReady = () => ready.catch(e => { ready = boot(); throw e; }); // si falla (p. ej. red), el siguiente request reintenta

const A = f => (q, r) => f(q, r).catch(e => r.status(500).json({ error: e.message }));
const UC = new Map(); // caché de sesión (60 s) para no consultar la base en cada petición
const me = async q => {
  const t = (q.headers.cookie || '').split('; ').find(c => c.startsWith('t='))?.slice(2) || '';
  const [id, exp, s] = t.split('.');
  if (!s || s !== sig(id + '.' + exp) || +exp < Date.now()) return;
  const c = UC.get(id); if (c && c.t > Date.now()) return c.u;
  const u = await one('SELECT id,name,role,must_change FROM users WHERE id=? AND active=1', [id]);
  if (u) UC.set(id, { u, t: Date.now() + 6e4 }); return u;
};
const auth = (q, r, n) => me(q).then(u => (q.u = u) ? n() : r.status(401).set('Set-Cookie', 's=; Secure; SameSite=Strict; Path=/; Max-Age=0').json({ error: 'No autorizado' }), e => r.status(500).json({ error: e.message }));
const adm = (q, r, n) => q.u.role == 'admin' ? n() : r.status(403).json({ error: 'Solo administradores' });
const isA = q => q.u.role == 'admin' ? 1 : 0;

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));
if (!process.env.VERCEL) app.use(express.static('public'));
app.use('/api', (q, r, n) => { r.set('Cache-Control', 'no-store'); n(); }); // datos privados: nunca en caché
app.use((q, r, n) => isReady().then(n, e => r.status(500).json({ error: 'Base de datos: ' + e.message })));
// Cookie "s" (legible por la página, sin datos): indica que hay sesión, para no consultar /api/boot en visitas públicas
const HINT = 's=1; Secure; SameSite=Strict; Path=/; Max-Age=2592000';

app.post('/api/login', A(async (q, r) => {
  const u = await one('SELECT * FROM users WHERE username=? AND active=1', [String(q.body.username || '').trim().toLowerCase()]);
  const ok = u && cr.timingSafeEqual(Buffer.from(hash(String(q.body.password || ''), u.pass.split(':')[0])), Buffer.from(u.pass));
  if (!ok) return r.status(401).json({ error: 'Usuario o clave incorrectos' });
  if (String(q.body.password) == DEF_PASS && !u.must_change) await db.execute({ sql: 'UPDATE users SET must_change=1 WHERE id=?', args: [u.id] }); // clave inicial: obliga a cambiarla
  UC.delete(String(u.id));
  const b = u.id + '.' + (Date.now() + 30 * 864e5);
  r.setHeader('Set-Cookie', [`t=${b}.${sig(b)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=2592000`, HINT]);
  r.json({ id: u.id, name: u.name, role: u.role });
}));
const DEF_PASS = 'cambiar123';
app.put('/api/password', auth, A(async (q, r) => { // cada usuario cambia su propia clave
  const u = await one('SELECT pass FROM users WHERE id=?', [q.u.id]), cur = String(q.body.current || ''), nw = String(q.body.password || '');
  if (!cr.timingSafeEqual(Buffer.from(hash(cur, u.pass.split(':')[0])), Buffer.from(u.pass))) return r.status(400).json({ error: 'La clave actual no es correcta' });
  if (nw.length < 6 || nw == DEF_PASS) return r.status(400).json({ error: 'La clave nueva debe tener al menos 6 caracteres y no puede ser la inicial' });
  await db.execute({ sql: 'UPDATE users SET pass=?,must_change=0 WHERE id=?', args: [hash(nw), q.u.id] }); UC.delete(String(q.u.id)); r.json({ ok: 1 });
}));
app.post('/api/logout', (q, r) => { r.setHeader('Set-Cookie', ['t=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0', 's=; Secure; SameSite=Strict; Path=/; Max-Age=0']); r.json({}); });
app.get('/api/me', auth, (q, r) => r.json(q.u));

let CAT = null; // caché del catálogo (10 s); se invalida al editar precios/usuarios
const loadCat = async () => { const [services, products, barbers] = await Promise.all([Q('SELECT * FROM services'), Q('SELECT * FROM products'), Q("SELECT id,name,lunch FROM users WHERE role='barbero' AND active=1")]); return { services, products, barbers }; };
const catalog = async () => (CAT && CAT.t > Date.now()) ? CAT.v : (CAT = { t: Date.now() + 10e3, v: await loadCat() }).v;
const view = (q, c) => isA(q) ? c : { services: c.services, products: c.products.map(({ cost, ...x }) => x), barbers: c.barbers.filter(b => b.id == q.u.id) };
app.get('/api/catalog', auth, A(async (q, r) => r.json(view(q, await catalog()))));
app.get('/api/boot', auth, A(async (q, r) => r.set('Set-Cookie', HINT).json({ u: q.u, ...view(q, await catalog()) }))); // sesión + catálogo en una sola petición
app.put('/api/catalog/:t', auth, adm, A(async (q, r) => {
  const t = q.params.t; if (!['services', 'products'].includes(t)) return r.sendStatus(404);
  const P = t == 'products', ins = P ? 'INSERT INTO products(name,price,active,cost) VALUES(?,?,?,?)' : "INSERT INTO services(name,price,active,duration,kind) VALUES(?,?,?,?,'corte')";
  await db.batch(q.body.items.filter(i => i.name).map(i => { const x = P ? +i.cost || 0 : +i.duration || 30; return i.id
    ? { sql: `UPDATE ${t} SET name=?,price=?,active=?,${P ? 'cost' : 'duration'}=? WHERE id=?`, args: [i.name, i.price, i.active, x, i.id] }
    : { sql: ins, args: [i.name, i.price, i.active, x] }; }), 'write');
  CAT = null; r.json({ ok: 1 });
}));

// ---- Espejo en tiempo real a Google Sheets vía Apps Script (gratis, sin Google Cloud) ----
// Si falla, el registro ya quedó guardado en Turso. Se envía en segundo plano para no hacer esperar al barbero.
let waitUntil = () => {}; try { waitUntil = require('@vercel/functions').waitUntil; } catch (e) {}
const GU = process.env.GOOGLE_SCRIPT_URL, GP = process.env.GOOGLE_SCRIPT_SECRET;
const ts = () => new Date(Date.now() - 5 * 36e5).toISOString().replace('T', ' ').slice(0, 19);
const ph = p => String(p || '').replace(/\D/g, '');
const gcall = (url, opt) => Promise.race([fetch(url, opt).then(x => x.json()), new Promise((_, j) => setTimeout(() => j(new Error('timeout')), 15000))]);
const mirror = (tab, row) => {
  if (!GU || !GP) return;
  const job = gcall(GU, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ secret: GP, tab, row }) })
    .then(x => { if (!x.ok) throw new Error(x.error); }).catch(e => console.error('Sheets:', e.message));
  try { waitUntil(job); } catch (e) {}
};
app.get('/api/sheets-test', auth, adm, A(async (q, r) => {
  if (!GU || !GP) return r.json({ ok: false, error: 'Faltan GOOGLE_SCRIPT_URL / GOOGLE_SCRIPT_SECRET en Vercel' });
  try { const x = await gcall(GU + '?secret=' + encodeURIComponent(GP)); r.json(x.ok ? { ok: true, hoja: x.hoja } : { ok: false, error: x.error || 'Respuesta inesperada' }); }
  catch (e) { r.json({ ok: false, error: e.message }); }
}));

// ---- Registro de cortes y ventas ----
const client = async (n, p) => {
  p = String(p || '').replace(/\D/g, '');
  if (!p) return n ? Number((await db.execute({ sql: 'INSERT INTO clients(name) VALUES(?)', args: [n] })).lastInsertRowid) : null; // solo nombre, sin celular
  if (p.length == 10) p = '57' + p;
  const had = await one('SELECT id FROM clients WHERE phone=?', [p]);
  await db.execute({ sql: "INSERT INTO clients(name,phone) VALUES(?,?) ON CONFLICT(phone) DO UPDATE SET name=COALESCE(NULLIF(excluded.name,''),name)", args: [n || '', p] });
  if (!had) await mirror('Clientes', [ts(), n || '', p]);
  return had ? had.id : (await one('SELECT id FROM clients WHERE phone=?', [p])).id;
};
const PAYS = ['efectivo', 'nequi', 'daviplata', 'tarjeta', 'transferencia'], pay = x => PAYS.includes(x) ? x : 'efectivo';
const phone = p => { p = String(p || '').replace(/\D/g, ''); return p ? (p.length == 10 ? '57' + p : p) : null; };
app.post('/api/cuts', auth, A(async (q, r) => {
  const b = q.body, cat = await catalog(), s = cat.services.find(x => x.id == b.service_id && x.kind == 'corte' && x.active);
  if (!s) return r.status(400).json({ error: 'Servicio inválido' });
  const ex = n => cat.services.find(x => x.kind == 'extra' && x.name == n)?.price || 0;
  const price = s.price + (b.beard ? ex('Barba') : 0) + (b.mask ? ex('Mascarilla') : 0), bid = isA(q) ? (+b.barber_id || q.u.id) : q.u.id; // precio calculado en servidor
  if (b.appt_id) { // "Atender": el cliente sale de la cita y la cita queda atendida
    const ap = await one("SELECT a.id,a.client_id,c.name,c.phone FROM appointments a LEFT JOIN clients c ON c.id=a.client_id WHERE a.id=? AND a.status='pendiente' AND (?=1 OR a.barber_id=?)", [b.appt_id, isA(q), q.u.id]);
    if (!ap) return r.status(400).json({ error: 'La cita ya no está pendiente' });
    const res = await db.batch([{ sql: 'INSERT INTO cuts(barber_id,client_id,service_id,beard,mask,price,appt_id,pay) VALUES(?,?,?,?,?,?,?,?)', args: [bid, ap.client_id, s.id, b.beard ? 1 : 0, b.mask ? 1 : 0, price, ap.id, pay(b.pay)] },
      { sql: "UPDATE appointments SET status='atendida' WHERE id=?", args: [ap.id] }], 'write');
    const id = Number(res[0].lastInsertRowid);
    mirror('Cortes', [ts(), id, cat.barbers.find(x => x.id == bid)?.name || '', ap.name || '', ap.phone || '', s.name, b.beard ? 'Sí' : 'No', b.mask ? 'Sí' : 'No', price]);
    return r.json({ id, price });
  }
  const p = phone(b.phone);
  if (p && !b.consent) return r.status(400).json({ error: 'Falta la autorización del cliente para guardar sus datos' });
  const ins = { sql: 'INSERT INTO cuts(barber_id,client_id,service_id,beard,mask,price,pay) VALUES(?,(SELECT id FROM clients WHERE phone=?),?,?,?,?,?)', args: [bid, p, s.id, b.beard ? 1 : 0, b.mask ? 1 : 0, price, pay(b.pay)] };
  const res = await db.batch(p ? [{ sql: 'SELECT id FROM clients WHERE phone=?', args: [p] },
    { sql: "INSERT INTO clients(name,phone) VALUES(?,?) ON CONFLICT(phone) DO UPDATE SET name=COALESCE(NULLIF(excluded.name,''),name)", args: [b.name || '', p] },
    { sql: 'UPDATE clients SET consent_at=COALESCE(consent_at,?),consent_v=COALESCE(consent_v,?) WHERE phone=?', args: [ts(), POL_V, p] }, ins] : [ins], 'write');
  const id = Number(res[res.length - 1].lastInsertRowid);
  if (p && !res[0].rows.length) mirror('Clientes', [ts(), b.name || '', p]);
  mirror('Cortes', [ts(), id, cat.barbers.find(x => x.id == bid)?.name || '', b.name || '', p || '', s.name, b.beard ? 'Sí' : 'No', b.mask ? 'Sí' : 'No', price]);
  r.json({ id, price });
}));
app.post('/api/sales', auth, A(async (q, r) => {
  const b = q.body, cat = await catalog(), p = cat.products.find(x => x.id == b.product_id && x.active), n = Math.max(1, +b.qty || 1);
  if (!p) return r.status(400).json({ error: 'Producto inválido' });
  const bid = isA(q) ? (+b.barber_id || q.u.id) : q.u.id, i = await db.execute({ sql: 'INSERT INTO sales(barber_id,product_id,qty,unit_price,unit_cost,total,pay) VALUES(?,?,?,?,?,?,?)', args: [bid, p.id, n, p.price, p.cost || 0, p.price * n, pay(b.pay)] }), id = Number(i.lastInsertRowid);
  mirror('Ventas', [ts(), id, cat.barbers.find(x => x.id == bid)?.name || '', p.name, n, p.price, p.price * n]);
  r.json({ id, total: p.price * n });
}));

// ---- Deshacer un registro: el barbero solo los suyos del día; el administrador cualquiera ----
for (const [t, tab] of [['cuts', 'Cortes'], ['sales', 'Ventas']]) app.delete(`/api/${t}/:id`, auth, A(async (q, r) => {
  const x = await one(`SELECT * FROM ${t} WHERE id=? AND (?=1 OR (barber_id=? AND substr(created_at,1,10)=?))`, [q.params.id, isA(q), q.u.id, today()]);
  if (!x) return r.status(403).json({ error: 'Solo puedes deshacer tus registros de hoy. Pide al administrador corregirlo.' });
  await db.batch([{ sql: `DELETE FROM ${t} WHERE id=?`, args: [x.id] }, ...(x.appt_id ? [{ sql: "UPDATE appointments SET status='pendiente' WHERE id=? AND status='atendida'", args: [x.appt_id] }] : [])], 'write');
  mirror(tab, [ts(), x.id, 'ANULADO por ' + q.u.name, '', '', '', '', '', -(x.price ?? x.total)]); r.json({ ok: 1 });
}));
app.put('/api/appointments/:id', auth, A(async (q, r) => { // atendida / no vino / volver a pendiente
  const s = q.body.status; if (!['pendiente', 'atendida', 'no_vino'].includes(s)) return r.status(400).json({ error: 'Estado inválido' });
  const i = await db.execute({ sql: "UPDATE appointments SET status=? WHERE id=? AND status!='cancelada' AND (?=1 OR barber_id=?)", args: [s, q.params.id, isA(q), q.u.id] });
  r.json({ ok: i.rowsAffected });
}));
// Todo lo de un día en una consulta: registros, citas, totales por barbero y comparación semanal
app.get('/api/day', auth, A(async (q, r) => {
  const d = /^\d{4}-\d\d-\d\d$/.test(q.query.date || '') ? q.query.date : today(), u = isA(q) ? null : q.u.id, p = { f: d + ' 00:00:00', t: d + ' 23:59:59', u };
  const ws = mon(d), wp = { f: ws + ' 00:00:00', t: d + ' 23:59:59', pf: addD(ws, -7) + ' 00:00:00', pt: addD(d, -7) + ' 23:59:59', u };
  const [cuts, sales, appts, wk] = await Promise.all([
    Q(`SELECT c.id,c.pay,substr(c.created_at,12,5) t,c.barber_id bid,u.name barber,s.name service,c.beard,c.mask,c.price,cl.name client,c.appt_id FROM cuts c JOIN users u ON u.id=c.barber_id JOIN services s ON s.id=c.service_id LEFT JOIN clients cl ON cl.id=c.client_id WHERE c.created_at BETWEEN :f AND :t AND (:u IS NULL OR c.barber_id=:u) ORDER BY c.id DESC`, p),
    Q(`SELECT x.id,x.pay,substr(x.created_at,12,5) t,x.barber_id bid,u.name barber,pr.name product,x.qty,x.total FROM sales x JOIN users u ON u.id=x.barber_id JOIN products pr ON pr.id=x.product_id WHERE x.created_at BETWEEN :f AND :t AND (:u IS NULL OR x.barber_id=:u) ORDER BY x.id DESC`, p),
    Q(`SELECT a.id,a.starts_at,COALESCE(a.dur,30) dur,a.status,a.notes,a.token,a.barber_id bid,u.name barber,c.name client,c.phone,a.svc,a.beard,a.mask FROM appointments a JOIN users u ON u.id=a.barber_id LEFT JOIN clients c ON c.id=a.client_id WHERE substr(a.starts_at,1,10)=? AND a.status!='cancelada' AND (?=1 OR a.barber_id=?) ORDER BY a.starts_at`, [d, isA(q), q.u.id]),
    one(`SELECT (SELECT COALESCE(SUM(price),0) FROM cuts WHERE created_at BETWEEN :f AND :t AND (:u IS NULL OR barber_id=:u))+(SELECT COALESCE(SUM(total),0) FROM sales WHERE created_at BETWEEN :f AND :t AND (:u IS NULL OR barber_id=:u)) cur,
      (SELECT COALESCE(SUM(price),0) FROM cuts WHERE created_at BETWEEN :pf AND :pt AND (:u IS NULL OR barber_id=:u))+(SELECT COALESCE(SUM(total),0) FROM sales WHERE created_at BETWEEN :pf AND :pt AND (:u IS NULL OR barber_id=:u)) prev`, wp)]);
  r.json({ date: d, cuts, sales, appts, wk });
}));
app.get('/api/clients/:id', auth, adm, A(async (q, r) => {
  const [c, cuts, appts] = await Promise.all([one('SELECT * FROM clients WHERE id=?', [q.params.id]),
    Q('SELECT c.created_at,s.name service,c.beard,c.mask,c.price,u.name barber FROM cuts c JOIN services s ON s.id=c.service_id JOIN users u ON u.id=c.barber_id WHERE c.client_id=? ORDER BY c.id DESC LIMIT 50', [q.params.id]),
    Q("SELECT a.starts_at,a.status,u.name barber FROM appointments a JOIN users u ON u.id=a.barber_id WHERE a.client_id=? ORDER BY a.starts_at DESC LIMIT 20", [q.params.id])]);
  if (!c) return r.status(404).json({ error: 'Cliente no encontrado' }); r.json({ ...c, cuts, appts });
}));
app.get('/api/users', auth, adm, A(async (q, r) => r.json(await Q('SELECT id,name,username,role,active FROM users ORDER BY role,name'))));

// ---- Reportes y proyecciones (barbero: solo lo suyo) ----
const fit = y => { // regresión lineal simple sobre valores mensuales
  const n = y.length; if (n < 2) return () => y[0] || 0;
  const mx = (n - 1) / 2, my = y.reduce((a, b) => a + b) / n; let a = 0, c = 0;
  y.forEach((v, i) => { a += (i - mx) * (v - my); c += (i - mx) ** 2; });
  return k => Math.max(0, my + a / c * (k - mx));
};
async function proj(u) {
  const m = (await Q(`SELECT m,SUM(n) n,SUM(r) r FROM(SELECT substr(created_at,1,7) m,1 n,price r,barber_id b FROM cuts UNION ALL SELECT substr(created_at,1,7),0,total,barber_id FROM sales) WHERE :u IS NULL OR b=:u GROUP BY m ORDER BY m DESC LIMIT 7`, { u })).reverse();
  const cur = new Date(Date.now() - 5 * 36e5).toISOString().slice(0, 7), part = m.length > 1 && m[m.length - 1].m == cur;
  if (part) m.pop(); // el mes en curso está incompleto: no entra a la regresión
  const fr = fit(m.map(x => x.r)), fn = fit(m.map(x => x.n)), base = m.length - 1 + (part ? 1 : 0);
  return { meses: m.length, p: [1, 3, 6].map(k => ({ k, cuts: Math.round(fn(base + k)), rev: Math.round(fr(base + k)) })) };
}
app.get('/api/stats', auth, A(async (q, r) => {
  const u = isA(q) ? null : q.u.id, p = { f: q.query.from + ' 00:00:00', t: q.query.to + ' 23:59:59', u }, W = 'created_at BETWEEN :f AND :t';
  const days = Math.max(1, Math.round((Date.parse(q.query.to) - Date.parse(q.query.from)) / 864e5) + 1), pv = { f: addD(q.query.from, -days) + ' 00:00:00', t: addD(q.query.from, -1) + ' 23:59:59', u };
  const U_ = '(:u IS NULL OR barber_id=:u)', TOT = `(SELECT COALESCE(SUM(price),0) FROM cuts WHERE ${W} AND ${U_})+(SELECT COALESCE(SUM(total),0) FROM sales WHERE ${W} AND ${U_})`;
  const ext = q.query.lite ? [] : [
    one(`SELECT ${TOT} rev,(SELECT COUNT(*) FROM cuts WHERE ${W} AND ${U_}) cuts`, pv), // periodo anterior de igual duración
    Q(`SELECT s.name,COUNT(*) n,SUM(c.price) rev FROM cuts c JOIN services s ON s.id=c.service_id WHERE c.${W} AND (:u IS NULL OR c.barber_id=:u) GROUP BY s.id ORDER BY rev DESC`, p),
    Q(`SELECT pay,SUM(v) total FROM(SELECT COALESCE(pay,'efectivo') pay,price v FROM cuts WHERE ${W} AND ${U_} UNION ALL SELECT COALESCE(pay,'efectivo'),total FROM sales WHERE ${W} AND ${U_}) GROUP BY pay ORDER BY total DESC`, p),
    one(`SELECT SUM(status='no_vino') ns,SUM(status IN('atendida','no_vino')) n FROM appointments WHERE starts_at BETWEEN substr(:f,1,10) AND substr(:t,1,10)||'T23:59' AND (:u IS NULL OR barber_id=:u)`, p),
    Q(`SELECT w,SUM(v) rev FROM(SELECT date(created_at,'weekday 0','-6 days') w,price v FROM cuts WHERE created_at>=:w0 AND ${U_} UNION ALL SELECT date(created_at,'weekday 0','-6 days'),total FROM sales WHERE created_at>=:w0 AND ${U_}) GROUP BY w ORDER BY w`, { u, w0: addD(mon(today()), -49) })];
  const [per, c, pr, prev, svc, pays, ns, weeks] = await Promise.all([
    Q(`SELECT u.id,u.name,
      (SELECT COUNT(*) FROM cuts WHERE barber_id=u.id AND ${W}) cuts,
      (SELECT COALESCE(SUM(price),0) FROM cuts WHERE barber_id=u.id AND ${W}) cut_rev,
      (SELECT COALESCE(SUM(total),0) FROM sales WHERE barber_id=u.id AND ${W}) sales_rev
      FROM users u WHERE u.role='barbero' AND (:u IS NULL OR u.id=:u)`, p),
    one(`SELECT COUNT(DISTINCT client_id) n FROM cuts WHERE ${W} AND (:u IS NULL OR barber_id=:u)`, p),
    q.query.lite ? null : proj(u), ...ext]);
  r.json({ per, clients: c.n, proj: pr, prev, svc, pays, ns, weeks });
}));

app.get('/api/clients', auth, adm, A(async (q, r) => r.json(await Q(
  'SELECT c.*,(SELECT MAX(created_at) FROM cuts WHERE client_id=c.id) last,(SELECT COUNT(*) FROM cuts WHERE client_id=c.id) visits FROM clients c'))));

// ---- Semana (lunes a domingo): renta de silla y comisión de productos ----
const today = () => new Date(Date.now() - 5 * 36e5).toISOString().slice(0, 10);
const addD = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const mon = d => addD(d, -((new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7));
const MIN = { slot_min: 5, horizon_days: 1, cancel_min: 0 }; // pisos: intervalo 0 dejaría el cálculo de horas en un ciclo sin fin
const NUM = { rent_weekly: 200000, commission_pct: 10, split_pct: 60, slot_min: 30, horizon_days: 14, notice_min: 60, max_pending: 2, lunch_min: 60, cancel_min: 120 }, STR = ['biz_name', 'biz_nit', 'biz_email', 'biz_phone', 'biz_addr'];
let CF = null; // caché de ajustes (10 s)
const cfgGet = async () => (CF && CF.t > Date.now()) ? CF.v : (CF = { t: Date.now() + 10e3, v: await (async () => {
  const c = Object.fromEntries((await Q('SELECT key,value FROM settings')).map(x => [x.key, x.value]));
  return { ...Object.fromEntries(Object.entries(NUM).map(([k, d]) => { const v = c[k] != null && c[k] !== '' && isFinite(c[k]) ? +c[k] : d; return [k, k in MIN && v < MIN[k] ? d : v]; })), ...Object.fromEntries(STR.map(k => [k, c[k] || ''])) };
})() }).v;
app.get('/api/settings', auth, adm, A(async (q, r) => r.json({ ...(await cfgGet()), models: await Q("SELECT id,name,model FROM users WHERE role='barbero' AND active=1") })));
app.put('/api/settings', auth, adm, A(async (q, r) => {
  const v = [...Object.keys(NUM).filter(k => q.body[k] != null).map(k => [k, Math.min(k.endsWith('_pct') ? 100 : 1e9, Math.max(MIN[k] || 0, +q.body[k] || NUM[k]))]), ...STR.filter(k => q.body[k] != null).map(k => [k, String(q.body[k]).trim().slice(0, 120)])];
  await db.batch([...v.map(([k, x]) => ({ sql: 'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', args: [k, x] })),
    ...(q.body.models || []).map(m => ({ sql: "UPDATE users SET model=? WHERE id=? AND role='barbero'", args: [m.model == 'split' ? 'split' : 'silla', m.id] }))], 'write'); CF = null; r.json({ ok: 1 });
}));
app.get('/api/week', auth, A(async (q, r) => {
  const u = isA(q) ? null : q.u.id, st = mon(/^\d{4}-\d\d-\d\d$/.test(q.query.start || '') ? q.query.start : today()), p = { f: st + ' 00:00:00', t: addD(st, 6) + ' 23:59:59', u }, W = 'created_at BETWEEN :f AND :t';
  const [rows, cfg, items, paid] = await Promise.all([
    Q(`SELECT u.id,u.name,u.model,
      (SELECT COUNT(*) FROM cuts WHERE barber_id=u.id AND ${W}) cuts,
      (SELECT COALESCE(SUM(price),0) FROM cuts WHERE barber_id=u.id AND ${W}) cut_rev,
      (SELECT COALESCE(SUM(qty),0) FROM sales WHERE barber_id=u.id AND ${W}) units,
      (SELECT COALESCE(SUM((unit_price-unit_cost)*qty),0) FROM sales WHERE barber_id=u.id AND ${W}) profit
      FROM users u WHERE u.role='barbero' AND u.active=1 AND (:u IS NULL OR u.id=:u)`, p),
    cfgGet(),
    u ? Q(`SELECT p.name,SUM(s.qty) qty,SUM((s.unit_price-s.unit_cost)*s.qty) profit FROM sales s JOIN products p ON p.id=s.product_id WHERE s.barber_id=:u AND s.created_at BETWEEN :f AND :t GROUP BY p.id`, p) : [],
    Q('SELECT barber_id,amount,paid_at FROM payouts WHERE week=? AND (? IS NULL OR barber_id=?)', [st, u, u])]);
  r.json({ start: st, rent: cfg.rent_weekly, pct: cfg.commission_pct, split: cfg.split_pct, items, rows: rows.map(x => {
    const commission = Math.round(x.profit * cfg.commission_pct / 100), sp = x.model == 'split', share = sp ? Math.round(x.cut_rev * cfg.split_pct / 100) : 0;
    const pd = paid.find(z => z.barber_id == x.id);
    return { ...x, commission, share, paid: pd || null, net: sp ? share + commission : Math.max(0, x.cut_rev + commission - cfg.rent_weekly) }; // porcentaje: sin renta; silla: se resta la renta
  }) });
}));

app.post('/api/payouts', auth, adm, A(async (q, r) => { // marcar la semana de un barbero como pagada (o deshacer)
  const b = q.body, w = mon(String(b.week || '')); if (!+b.barber_id) return r.status(400).json({ error: 'Falta el barbero' });
  if (b.undo) await db.execute({ sql: 'DELETE FROM payouts WHERE barber_id=? AND week=?', args: [b.barber_id, w] });
  else await db.execute({ sql: 'INSERT INTO payouts(barber_id,week,amount,paid_at,by) VALUES(?,?,?,?,?) ON CONFLICT(barber_id,week) DO UPDATE SET amount=excluded.amount,paid_at=excluded.paid_at,by=excluded.by', args: [b.barber_id, w, +b.amount || 0, ts(), q.u.id] });
  r.json({ ok: 1 });
}));

// ---- Ausencias y festivos: barber_id NULL = toda la barbería; sin hora = día completo ----
const offOf = async (bid, date) => Q('SELECT start,"end" AS e FROM timeoff WHERE date=? AND (barber_id IS NULL OR barber_id=?)', [date, bid]);
app.get('/api/timeoff', auth, A(async (q, r) => r.json(await Q('SELECT t.id,t.barber_id bid,u.name barber,t.date,t.start,t."end" AS "end",t.note FROM timeoff t LEFT JOIN users u ON u.id=t.barber_id WHERE t.date>=? AND (?=1 OR t.barber_id IS NULL OR t.barber_id=?) ORDER BY t.date,t.start', [today(), isA(q), q.u.id]))));
app.post('/api/timeoff', auth, A(async (q, r) => {
  const b = q.body, bid = isA(q) ? (+b.barber_id || null) : q.u.id, tm = x => /^\d\d:\d\d$/.test(x || '') ? x : null, st = tm(b.start), en = tm(b.end);
  if (!/^\d{4}-\d\d-\d\d$/.test(b.date || '') || b.date < today()) return r.status(400).json({ error: 'Elige un día de hoy en adelante' });
  if ((st || en) && !(st && en && st < en)) return r.status(400).json({ error: 'Revisa las horas: desde debe ser antes de hasta' });
  if (!st && await one('SELECT 1 x FROM timeoff WHERE date=? AND start IS NULL AND barber_id IS ?', [b.date, bid])) return r.json({ ok: 1, pend: 0 });
  await db.execute({ sql: 'INSERT INTO timeoff(barber_id,date,start,"end",note,by) VALUES(?,?,?,?,?,?)', args: [bid, b.date, st, en, String(b.note || '').trim().slice(0, 60), q.u.id] });
  const pend = await one(`SELECT COUNT(*) n FROM appointments WHERE status='pendiente' AND substr(starts_at,1,10)=? AND (? IS NULL OR barber_id=?)${st ? " AND substr(starts_at,12,5)<? AND time(starts_at,'+'||COALESCE(dur,30)||' minutes')>?" : ''}`, [b.date, bid, bid, ...(st ? [en, st] : [])]);
  r.json({ ok: 1, pend: pend.n }); // citas que ya estaban en ese tiempo: hay que avisarles
}));
app.delete('/api/timeoff/:id', auth, A(async (q, r) => {
  const i = await db.execute({ sql: 'DELETE FROM timeoff WHERE id=? AND (?=1 OR barber_id=?)', args: [q.params.id, isA(q), q.u.id] });
  r.json({ ok: i.rowsAffected });
}));

// ---- Reservas públicas (reglas editables en Ajustes) ----
const POL_V = 1; // versión de la política de privacidad aceptada
const hm = t => { const [h, m] = String(t || '').split(':'); return +h * 60 + (+m || 0); }, fm = n => String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');
const ex2 = (c, n, d) => c.services.find(x => x.kind == 'extra' && x.name == n)?.duration || d;
const svcDur = (c, s, b, m) => (s.duration || 30) + (b ? ex2(c, 'Barba', 15) : 0) + (m ? ex2(c, 'Mascarilla', 10) : 0);
const inRange = (d, g) => /^\d{4}-\d\d-\d\d$/.test(d || '') && d >= today() && d <= addD(today(), g.horizon_days);
const minsTo = st => (Date.parse(st + ':00Z') - (Date.now() - 5 * 36e5)) / 6e4;
async function freeSlots(b, date, d, g, skip = 0) { // b = {id, lunch}; skip = cita que se está moviendo
  const wd = new Date(date + 'T00:00:00Z').getUTCDay();
  const [av, off, ap] = await Promise.all([Q('SELECT start,"end" AS e FROM availability WHERE barber_id=? AND weekday=?', [b.id, wd]), offOf(b.id, date),
    Q("SELECT starts_at,COALESCE(dur,30) dur FROM appointments WHERE barber_id=? AND status='pendiente' AND substr(starts_at,1,10)=? AND id!=?", [b.id, date, skip])]);
  if (off.some(o => !o.start)) return []; // día bloqueado completo
  const busy = ap.map(a => { const t = hm(a.starts_at.slice(11, 16)); return [t, t + a.dur]; }), n = new Date(Date.now() - 5 * 36e5), out = [];
  for (const o of off) busy.push([hm(o.start), hm(o.e)]);
  if (b.lunch) busy.push([hm(b.lunch), hm(b.lunch) + g.lunch_min]); // almuerzo bloqueado todos los días
  const min = date == today() ? n.getUTCHours() * 60 + n.getUTCMinutes() + g.notice_min : -1;
  const step = Math.max(5, g.slot_min || 30); // nunca 0: evita un ciclo sin fin
  for (const w of av) for (let t = hm(w.start); t + d <= hm(w.e) && t < 1440; t += step) if (t >= min && !busy.some(([a, e]) => t < e && t + d > a)) out.push(t);
  return out;
}
app.get('/api/public/info', A(async (q, r) => {
  const [c, g, av, off] = await Promise.all([catalog(), cfgGet(), Q('SELECT DISTINCT barber_id b,weekday w FROM availability'), Q('SELECT DISTINCT COALESCE(barber_id,0) b,date d FROM timeoff WHERE start IS NULL AND date>=?', [today()])]);
  const open = {}; for (const x of av) (open[x.b] = open[x.b] || []).push(x.w); // días que trabaja cada barbero
  // información pública: la CDN de Vercel la sirve en caché sin despertar la función
  r.set('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=300').json({ services: c.services.filter(x => x.kind == 'corte' && x.active).map(({ id, name, price, duration }) => ({ id, name, price, dur: duration || 30 })),
    extras: Object.fromEntries(c.services.filter(x => x.kind == 'extra').map(x => [x.name, x.price])), xdur: Object.fromEntries(c.services.filter(x => x.kind == 'extra').map(x => [x.name, x.duration || 0])),
    barbers: c.barbers.map(({ id, name }) => ({ id, name, open: open[id] || [] })), off, cancel: g.cancel_min,
    days: g.horizon_days, wa: process.env.SHOP_WHATSAPP || '', biz: { name: g.biz_name, nit: g.biz_nit, email: g.biz_email, phone: g.biz_phone, addr: g.biz_addr } });
}));
app.get('/api/public/slots', A(async (q, r) => {
  const [g, c] = await Promise.all([cfgGet(), catalog()]), { barber, date, beard, mask, service, t } = q.query; if (!inRange(date, g)) return r.json({ slots: [] });
  let list, d, skip = 0;
  if (t) { const a = await one("SELECT id,barber_id,COALESCE(dur,30) dur FROM appointments WHERE token=? AND status='pendiente'", [t]); if (!a) return r.json({ slots: [] }); list = c.barbers.filter(b => b.id == a.barber_id); d = a.dur; skip = a.id; }
  else { const s = c.services.find(x => x.id == service && x.kind == 'corte' && x.active); if (!s) return r.json({ slots: [] }); list = c.barbers.filter(b => !+barber || b.id == +barber); d = svcDur(c, s, +beard, +mask); }
  const sets = await Promise.all(list.map(b => freeSlots(b, date, d, g, skip)));
  r.json({ slots: [...new Set(sets.flat())].sort((a, b) => a - b).map(fm) });
}));
app.post('/api/public/book', A(async (q, r) => {
  const b = q.body; if (b.hp) return r.json({ ok: 1 }); // campo trampa anti-bots
  const [c, g] = await Promise.all([catalog(), cfgGet()]), s = c.services.find(x => x.id == b.service_id && x.kind == 'corte' && x.active), p = phone(b.phone), name = String(b.name || '').trim().slice(0, 60);
  if (!s || !inRange(b.date, g) || !/^\d\d:\d\d$/.test(b.time || '')) return r.status(400).json({ error: 'Datos de la cita inválidos' });
  if (!b.consent) return r.status(400).json({ error: 'Debes autorizar el tratamiento de tus datos' });
  if (!p || p.length < 12 || name.length < 2) return r.status(400).json({ error: 'Escribe tu nombre y un celular válido' });
  const pend = await one("SELECT COUNT(*) n FROM appointments a JOIN clients c ON c.id=a.client_id WHERE c.phone=? AND a.status='pendiente' AND a.starts_at>=?", [p, today()]);
  if (pend.n >= g.max_pending) return r.status(429).json({ error: 'Ya tienes ' + g.max_pending + ' citas pendientes. Escríbenos para cambiarlas.' });
  const d = svcDur(c, s, +b.beard, +b.mask), t = hm(b.time), start = b.date + 'T' + b.time, free = [];
  for (const x of c.barbers.filter(x => !+b.barber || x.id == +b.barber)) if ((await freeSlots(x, b.date, d, g)).includes(t)) free.push(x);
  const cid = await client(name, p), what = s.name + (b.beard ? ' + barba' : '') + (b.mask ? ' + mascarilla' : ''), token = cr.randomBytes(12).toString('base64url');
  for (const x of free) { // el INSERT condicional evita que dos clientes tomen la misma hora
    const i = await db.execute({ sql: `INSERT INTO appointments(barber_id,client_id,starts_at,dur,notes,token,svc,beard,mask) SELECT :b,:c,:s,:d,:n,:k,:sv,:bd,:m WHERE NOT EXISTS(SELECT 1 FROM appointments a WHERE a.barber_id=:b AND a.status='pendiente' AND datetime(a.starts_at)<datetime(:e) AND datetime(a.starts_at,'+'||COALESCE(a.dur,30)||' minutes')>datetime(:s))`,
      args: { b: x.id, c: cid, s: start, d, n: 'Web · ' + what, k: token, sv: s.id, bd: b.beard ? 1 : 0, m: b.mask ? 1 : 0, e: b.date + 'T' + fm(t + d) } });
    if (i.rowsAffected) {
      await db.execute({ sql: 'UPDATE clients SET consent_at=COALESCE(consent_at,?),consent_v=COALESCE(consent_v,?) WHERE id=?', args: [ts(), POL_V, cid] }); // constancia de la autorización
      mirror('Citas', [ts(), b.date + ' ' + b.time, x.name, name, p, what]); return r.json({ ok: 1, barber: x.name, dur: d, token });
    }
  }
  r.status(409).json({ error: 'Esa hora acaba de ser tomada. Elige otra.' });
}));
const apptBy = t => one('SELECT a.id,a.barber_id,a.starts_at,a.dur,a.notes,a.status,u.name barber,c.name client,c.phone FROM appointments a JOIN users u ON u.id=a.barber_id LEFT JOIN clients c ON c.id=a.client_id WHERE a.token=?', [String(t || '')]);
app.get('/api/public/appt', A(async (q, r) => {
  const [a, g] = await Promise.all([apptBy(q.query.t), cfgGet()]); if (!a) return r.status(404).json({ error: 'No encontramos esta cita' });
  r.json({ barber: a.barber, bid: a.barber_id, dur: a.dur || 30, date: a.starts_at.slice(0, 10), time: a.starts_at.slice(11, 16), what: (a.notes || '').replace('Web · ', ''), status: a.status, canChange: a.status == 'pendiente' && minsTo(a.starts_at) >= g.cancel_min, cancel_min: g.cancel_min, days: g.horizon_days });
}));
app.post('/api/public/cancel', A(async (q, r) => {
  const [a, g] = await Promise.all([apptBy(q.body.t), cfgGet()]); if (!a || a.status != 'pendiente') return r.status(404).json({ error: 'La cita ya no está activa' });
  if (minsTo(a.starts_at) < g.cancel_min) return r.status(409).json({ error: 'Ya no se puede cancelar en línea. Escríbenos por WhatsApp.' });
  await db.execute({ sql: "UPDATE appointments SET status='cancelada' WHERE id=?", args: [a.id] });
  mirror('Citas', [ts(), a.starts_at.replace('T', ' '), a.barber, a.client || '', a.phone || '', 'CANCELADA · ' + (a.notes || '')]); r.json({ ok: 1 });
}));
app.post('/api/public/resched', A(async (q, r) => {
  const b = q.body, [a, g, c] = await Promise.all([apptBy(b.t), cfgGet(), catalog()]); if (!a || a.status != 'pendiente') return r.status(404).json({ error: 'La cita ya no está activa' });
  if (minsTo(a.starts_at) < g.cancel_min) return r.status(409).json({ error: 'Ya no se puede cambiar en línea. Escríbenos por WhatsApp.' });
  if (!inRange(b.date, g) || !/^\d\d:\d\d$/.test(b.time || '')) return r.status(400).json({ error: 'Fecha u hora inválida' });
  const d = a.dur || 30, t = hm(b.time), x = c.barbers.find(z => z.id == a.barber_id);
  if (!x || !(await freeSlots(x, b.date, d, g, a.id)).includes(t)) return r.status(409).json({ error: 'Esa hora no está disponible. Elige otra.' });
  const i = await db.execute({ sql: `UPDATE appointments SET starts_at=:s WHERE id=:id AND NOT EXISTS(SELECT 1 FROM appointments o WHERE o.id!=:id AND o.barber_id=:b AND o.status='pendiente' AND datetime(o.starts_at)<datetime(:e) AND datetime(o.starts_at,'+'||COALESCE(o.dur,30)||' minutes')>datetime(:s))`,
    args: { s: b.date + 'T' + b.time, id: a.id, b: a.barber_id, e: b.date + 'T' + fm(t + d) } });
  if (!i.rowsAffected) return r.status(409).json({ error: 'Esa hora acaba de ser tomada. Elige otra.' });
  mirror('Citas', [ts(), b.date + ' ' + b.time, a.barber, a.client || '', a.phone || '', 'REAGENDADA (antes ' + a.starts_at.replace('T', ' ') + ')']); r.json({ ok: 1 });
}));
app.put('/api/lunch', auth, A(async (q, r) => { // el barbero fija su almuerzo; el admin el de cualquiera
  const id = isA(q) ? +q.body.barber_id : q.u.id, v = /^\d\d:\d\d$/.test(q.body.lunch || '') ? q.body.lunch : null; if (!id) return r.status(400).json({ error: 'Falta el barbero' });
  await db.execute({ sql: "UPDATE users SET lunch=? WHERE id=? AND role='barbero'", args: [v, id] }); CAT = null; r.json({ ok: 1 });
}));
app.delete('/api/clients/:id', auth, adm, A(async (q, r) => { // derecho de supresión: borra los datos personales, conserva los números
  await db.batch([{ sql: 'UPDATE cuts SET client_id=NULL WHERE client_id=?', args: [q.params.id] }, { sql: "UPDATE appointments SET status='cancelada',client_id=NULL WHERE client_id=?", args: [q.params.id] }, { sql: 'DELETE FROM clients WHERE id=?', args: [q.params.id] }], 'write'); r.json({ ok: 1 });
}));

// ---- Agenda y disponibilidad ----
app.get('/api/appointments', auth, A(async (q, r) => r.json(await Q(
  `SELECT a.id,a.starts_at,a.notes,a.dur,a.token,a.status,u.name barber,c.name client,c.phone FROM appointments a JOIN users u ON u.id=a.barber_id LEFT JOIN clients c ON c.id=a.client_id
   WHERE a.starts_at>=? AND a.status='pendiente' AND (?=1 OR a.barber_id=?) ORDER BY a.starts_at`, [q.query.from || '', isA(q), q.u.id]))));
app.post('/api/appointments', auth, A(async (q, r) => {
  const b = q.body, bar = isA(q) ? +b.barber_id : q.u.id, c = await catalog(), s = c.services.find(x => x.id == b.service_id && x.kind == 'corte');
  if (!bar || !s || !/^\d{4}-\d\d-\d\d$/.test(b.date || '') || !/^\d\d:\d\d$/.test(b.time || '')) return r.status(400).json({ error: 'Elige barbero, servicio, día y hora' });
  const d = svcDur(c, s, +b.beard, +b.mask), st = b.date + 'T' + b.time, what = s.name + (b.beard ? ' + barba' : '') + (b.mask ? ' + mascarilla' : '');
  const i = await db.execute({ sql: `INSERT INTO appointments(barber_id,client_id,starts_at,dur,notes,token,svc,beard,mask) SELECT :b,:c,:s,:d,:n,:k,:sv,:bd,:m WHERE NOT EXISTS(SELECT 1 FROM appointments a WHERE a.barber_id=:b AND a.status='pendiente' AND datetime(a.starts_at)<datetime(:e) AND datetime(a.starts_at,'+'||COALESCE(a.dur,30)||' minutes')>datetime(:s))`,
    args: { b: bar, c: await client(String(b.name || '').trim().slice(0, 60), b.phone), s: st, d, n: 'Equipo · ' + what, k: cr.randomBytes(12).toString('base64url'), sv: s.id, bd: b.beard ? 1 : 0, m: b.mask ? 1 : 0, e: b.date + 'T' + fm(hm(b.time) + d) } });
  if (!i.rowsAffected) return r.status(409).json({ error: 'Ese horario se cruza con otra cita del barbero' });
  r.json({ ok: 1 });
}));
app.delete('/api/appointments/:id', auth, A(async (q, r) => {
  await db.execute({ sql: "UPDATE appointments SET status='cancelada' WHERE id=? AND (?=1 OR barber_id=?)", args: [q.params.id, isA(q), q.u.id] }); r.json({ ok: 1 });
}));
app.get('/api/availability', auth, A(async (q, r) => r.json(await Q('SELECT id,barber_id,weekday,start,"end" AS "end" FROM availability WHERE ?=1 OR barber_id=?', [isA(q), q.u.id]))));
app.put('/api/availability', auth, adm, A(async (q, r) => {
  await db.batch([{ sql: 'DELETE FROM availability WHERE barber_id=?', args: [q.body.barber_id] },
    ...q.body.rows.filter(x => /^\d\d:\d\d$/.test(x.start) && /^\d\d:\d\d$/.test(x.end) && x.start < x.end).map(x => ({ sql: 'INSERT INTO availability(barber_id,weekday,start,"end") VALUES(?,?,?,?)', args: [q.body.barber_id, x.weekday, x.start, x.end] }))], 'write');
  r.json({ ok: 1 });
}));

// ---- Usuarios (crear / actualizar / restablecer clave / desactivar) ----
app.post('/api/users', auth, adm, A(async (q, r) => {
  const b = q.body, un = String(b.username || '').trim().toLowerCase(), nm = String(b.name || '').trim(), role = b.role == 'admin' ? 'admin' : 'barbero';
  if (!un || !nm) return r.status(400).json({ error: 'Falta nombre o usuario' });
  if (!/^[a-z0-9._-]{3,30}$/.test(un)) return r.status(400).json({ error: 'El usuario debe tener de 3 a 30 letras o números, sin espacios ni tildes' });
  const e = await one('SELECT id FROM users WHERE username=?', [un]), id = +b.id || null;
  if (e && e.id != id) return r.status(409).json({ error: 'Ese usuario ya existe. Elige otro.' });
  if (id == q.u.id && (!b.active || role != 'admin')) return r.status(400).json({ error: 'No puedes desactivarte ni quitarte el rol de administrador' });
  if (id) await db.execute({ sql: 'UPDATE users SET name=?,username=?,role=?,active=?' + (b.password ? ',pass=?,must_change=1' : '') + ' WHERE id=?', args: [nm, un, role, b.active ? 1 : 0, ...(b.password ? [hash(b.password)] : []), id] });
  else await db.execute({ sql: 'INSERT INTO users(name,username,pass,role,must_change) VALUES(?,?,?,?,1)', args: [nm, un, hash(b.password || DEF_PASS), role] });
  CAT = null; UC.clear(); r.json({ ok: 1 });
}));

// ---- Exportación CSV (sesión admin, o ?key=EXPORT_KEY para Google Sheets IMPORTDATA) ----
const EX = {
  cuts: `SELECT c.id,c.created_at fecha,u.name barbero,cl.name cliente,cl.phone telefono,s.name servicio,c.beard barba,c.mask mascarilla,c.price precio,c.pay pago FROM cuts c JOIN users u ON u.id=c.barber_id JOIN services s ON s.id=c.service_id LEFT JOIN clients cl ON cl.id=c.client_id ORDER BY c.id`,
  sales: `SELECT s.id,s.created_at fecha,u.name barbero,p.name producto,s.qty cantidad,s.unit_price precio,s.total,s.pay pago FROM sales s JOIN users u ON u.id=s.barber_id JOIN products p ON p.id=s.product_id ORDER BY s.id`,
  clients: `SELECT c.name nombre,c.phone telefono,c.cycle_days ciclo_dias,c.consent_at autorizacion,(SELECT COUNT(*) FROM cuts WHERE client_id=c.id) cortes,(SELECT MAX(created_at) FROM cuts WHERE client_id=c.id) ultimo_corte,date((SELECT MAX(created_at) FROM cuts WHERE client_id=c.id),'+'||c.cycle_days||' days') proximo_corte FROM clients c`,
  resumen: `SELECT substr(c.created_at,1,7) mes,u.name barbero,COUNT(*) cortes,SUM(c.price) ingresos_cortes,(SELECT COALESCE(SUM(total),0) FROM sales s WHERE s.barber_id=u.id AND substr(s.created_at,1,7)=substr(c.created_at,1,7)) ventas FROM cuts c JOIN users u ON u.id=c.barber_id GROUP BY mes,u.id`
};
const csv = rows => rows.length ? [Object.keys(rows[0]).join(','), ...rows.map(o => Object.values(o).map(v => '"' + String(v ?? '').replace(/"/g, '""') + '"').join(','))].join('\n') : '';
app.get('/api/export/:n', A(async (q, r) => {
  const u = await me(q); if (!((KEY && q.query.key === KEY) || u?.role == 'admin')) return r.sendStatus(401);
  const sql = EX[q.params.n.replace('.csv', '')]; if (!sql) return r.sendStatus(404);
  r.type('text/csv; charset=utf-8').send('\ufeff' + csv(await Q(sql)));
}));

module.exports = app;
if (require.main === module) app.listen(process.env.PORT || 3000, () => console.log('Barbería en http://localhost:' + (process.env.PORT || 3000)));
