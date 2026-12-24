const express = require('express'), { createClient } = require('@libsql/client'), cr = require('crypto');
const SECRET = process.env.SECRET || (process.env.VERCEL ? null : 'dev-secret'), KEY = process.env.EXPORT_KEY || '';
if (!SECRET) throw new Error('Falta la variable de entorno SECRET');
const db = createClient({ url: process.env.TURSO_DATABASE_URL || 'file:local.db', authToken: process.env.TURSO_AUTH_TOKEN });
const Q = async (sql, args = []) => (await db.execute({ sql, args })).rows.map(r => ({ ...r }));
const one = async (...a) => (await Q(...a))[0];
const NOW = "(datetime('now','-5 hours'))"; // hora Colombia (UTC-5)

const hash = (p, s = cr.randomBytes(16).toString('hex')) => s + ':' + cr.scryptSync(p, s, 32).toString('hex'); // las claves viejas (sal de 8 bytes) siguen sirviendo
const passOk = (p, stored) => { const h = Buffer.from(hash(String(p || ''), String(stored).split(':')[0])), s = Buffer.from(String(stored)); return h.length == s.length && cr.timingSafeEqual(h, s); };
// Clave temporal legible (sin 0/O, 1/l/I) para usuarios nuevos: reemplaza la clave inicial fija
const tempPass = () => Array.from(cr.randomBytes(10), b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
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
  // Base nueva: claves iniciales de INIT_PASS o aleatorias (se muestran una sola vez en el registro del servidor)
  const P = {}, u = (n, un, role) => ({ sql: 'INSERT INTO users(name,username,pass,role,must_change) VALUES(?,?,?,?,1)', args: [n, un, hash(P[un] = process.env.INIT_PASS || tempPass()), role] });
  await db.batch(['ALTER TABLE users ADD COLUMN must_change INT DEFAULT 0', u('Admin 1', 'admin1', 'admin'), u('Admin 2', 'admin2', 'admin'), ...[1, 2, 3, 4, 5].map(i => u('Barbero ' + i, 'barbero' + i, 'barbero'))], 'write');
  if (!process.env.INIT_PASS) console.log('Claves iniciales:', P);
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
  if (!has('users', 'cal_token')) st.push('ALTER TABLE users ADD COLUMN cal_token TEXT', 'ALTER TABLE users ADD COLUMN ext_url TEXT', 'ALTER TABLE users ADD COLUMN ext_at INT', 'ALTER TABLE users ADD COLUMN ext_err TEXT');
  if (!has('users', 'email')) st.push('ALTER TABLE users ADD COLUMN email TEXT', 'ALTER TABLE appointments ADD COLUMN inv_seq INT DEFAULT 0');
  if (!S.has('push_subs')) st.push('CREATE TABLE IF NOT EXISTS push_subs(id INTEGER PRIMARY KEY,user_id INT,endpoint TEXT UNIQUE,p256dh TEXT,auth TEXT,created_at TEXT)');
  if (!S.has('ext_busy')) st.push('CREATE TABLE IF NOT EXISTS ext_busy(barber_id INT,s TEXT,e TEXT)', 'CREATE INDEX IF NOT EXISTS i_ext ON ext_busy(barber_id,s)');
  if (!S.has('settings')) st.push('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT)');
  if (!has('users', 'token_ver')) st.push('ALTER TABLE users ADD COLUMN token_ver INT DEFAULT 0'); // subirlo cierra todas las sesiones de la persona
  if (!S.has('login_attempts')) st.push('CREATE TABLE IF NOT EXISTS login_attempts(key TEXT PRIMARY KEY,n INT,first INT,until INT)');
  // Índices para las consultas frecuentes (semana por barbero, clientes, agenda)
  for (const [n, d] of [['i_cuts_b', 'cuts(barber_id,created_at)'], ['i_cuts_c', 'cuts(client_id)'], ['i_sales_b', 'sales(barber_id,created_at)'], ['i_ap', 'appointments(barber_id,starts_at)'], ['i_ap_c', 'appointments(client_id)']])
    if (!S.has(n)) st.push(`CREATE INDEX IF NOT EXISTS ${n} ON ${d}`);
  if (st.length) await db.batch(st, 'write');
};

// ---- Fase 1 multi-negocio: solo agrega. Todo lo existente pasa a ser del negocio 1 (ÁUREO) ----
// El código todavía lee como antes; las filas nuevas toman business_id = 1 por defecto.
// Volver a la versión anterior es seguro: ignora las columnas y tablas nuevas.
const TENANT_TABLES = ['clients', 'services', 'products', 'cuts', 'sales', 'appointments', 'availability', 'timeoff', 'payouts', 'push_subs', 'ext_busy'];
const migrateTenancy = async S => {
  const has = (t, c) => !!S.get(t)?.has(c), st = [];
  if (!S.has('businesses')) st.push(`CREATE TABLE IF NOT EXISTS businesses(id INTEGER PRIMARY KEY,slug TEXT UNIQUE NOT NULL,name TEXT NOT NULL,type TEXT DEFAULT 'barberia',status TEXT DEFAULT 'activo',plan TEXT,timezone TEXT DEFAULT 'America/Bogota',contact TEXT,notes TEXT,created_at TEXT DEFAULT ${NOW})`);
  st.push("INSERT OR IGNORE INTO businesses(id,slug,name,type) VALUES(1,'aureo',COALESCE((SELECT NULLIF(value,'') FROM settings WHERE key='biz_name'),'ÁUREO'),'barberia')");
  for (const t of TENANT_TABLES) if (S.has(t) && !has(t, 'business_id')) st.push(`ALTER TABLE ${t} ADD COLUMN business_id INT NOT NULL DEFAULT 1`);
  if (!S.has('memberships')) st.push(`CREATE TABLE IF NOT EXISTS memberships(id INTEGER PRIMARY KEY,user_id INT NOT NULL,business_id INT NOT NULL,role TEXT NOT NULL CHECK(role IN('owner','admin','staff')),perms TEXT,model TEXT DEFAULT 'silla',lunch TEXT,active INT DEFAULT 1,created_at TEXT DEFAULT ${NOW},UNIQUE(user_id,business_id))`);
  if (!has('users', 'is_superadmin')) st.push('ALTER TABLE users ADD COLUMN is_superadmin INT NOT NULL DEFAULT 0'); // cuenta de la plataforma: no pertenece a ningún negocio
  if (!S.has('audit_log')) st.push(`CREATE TABLE IF NOT EXISTS audit_log(id INTEGER PRIMARY KEY,at TEXT DEFAULT ${NOW},actor INT,action TEXT,business_id INT,detail TEXT)`);
  if (S.has('businesses') && !has('businesses', 'contact')) st.push('ALTER TABLE businesses ADD COLUMN contact TEXT', 'ALTER TABLE businesses ADD COLUMN notes TEXT');
  if (!S.has('business_settings')) st.push('CREATE TABLE IF NOT EXISTS business_settings(business_id INT NOT NULL,key TEXT NOT NULL,value TEXT,PRIMARY KEY(business_id,key))');
  // Fase 2: únicos por negocio. Conviven con los únicos anteriores (así una versión anterior sigue funcionando);
  // los anteriores se quitan con relaxUniques() cuando exista un segundo negocio.
  for (const [n, d] of [['ux_clients_b', 'clients(business_id,phone)'], ['ux_services_b', 'services(business_id,name)'], ['ux_products_b', 'products(business_id,name)'], ['ux_payouts_b', 'payouts(business_id,barber_id,week)'],
    ['i_cuts_bz', 'cuts(business_id,created_at)'], ['i_sales_bz', 'sales(business_id,created_at)'], ['i_ap_bz', 'appointments(business_id,barber_id,starts_at)'], ['i_mem_b', 'memberships(business_id,role)']])
    if (!S.has(n)) st.push(`CREATE ${n.startsWith('ux') ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${n} ON ${d}`);
  await db.batch(st, 'write');
};
// Desde la fase 2 las membresías y los ajustes por negocio son la fuente de verdad. Al arrancar solo se completa lo que falte:
// un usuario sin ningún acceso (creado por una versión anterior) entra a ÁUREO, y ÁUREO siempre tiene un dueño.
const syncTenancy = () => db.batch([
  "INSERT INTO memberships(user_id,business_id,role,model,lunch,active) SELECT id,1,CASE role WHEN 'admin' THEN 'admin' ELSE 'staff' END,model,lunch,active FROM users u WHERE COALESCE(u.is_superadmin,0)=0 AND NOT EXISTS(SELECT 1 FROM memberships m WHERE m.user_id=u.id)",
  "UPDATE memberships SET role='owner' WHERE business_id=1 AND NOT EXISTS(SELECT 1 FROM memberships WHERE business_id=1 AND role='owner' AND active=1) AND user_id=(SELECT MIN(user_id) FROM memberships WHERE business_id=1 AND role='admin' AND active=1)",
  "INSERT INTO business_settings(business_id,key,value) SELECT 1,key,value FROM settings WHERE key NOT LIKE 'vapid%' ON CONFLICT(business_id,key) DO NOTHING"
], 'write');
// Quita los únicos globales de clientes, servicios, productos y pagos (dos negocios pueden tener el mismo celular o el mismo
// nombre de servicio). En una sola transacción, por tabla: 1) copia exacta en _old_<tabla> (se conserva para volver atrás),
// 2) se recrea la tabla con el único por negocio, 3) vuelven todas las filas con los mismos números (id).
// No se renombra nada, así las demás tablas siguen apuntando a la tabla de siempre. Con las referencias diferidas,
// si faltara una sola fila la base rechaza todo el cambio y nada queda a medias.
const RELAX = {
  clients: `CREATE TABLE clients(id INTEGER PRIMARY KEY,name TEXT,phone TEXT,cycle_days INT DEFAULT 21,created_at TEXT DEFAULT ${NOW},consent_at TEXT,consent_v INT,business_id INT NOT NULL DEFAULT 1,UNIQUE(business_id,phone))`,
  services: "CREATE TABLE services(id INTEGER PRIMARY KEY,name TEXT,kind TEXT CHECK(kind IN('corte','extra')),price REAL,active INT DEFAULT 1,duration INT,business_id INT NOT NULL DEFAULT 1,UNIQUE(business_id,name))",
  products: 'CREATE TABLE products(id INTEGER PRIMARY KEY,name TEXT,price REAL,active INT DEFAULT 1,cost REAL DEFAULT 0,business_id INT NOT NULL DEFAULT 1,UNIQUE(business_id,name))',
  payouts: 'CREATE TABLE payouts(id INTEGER PRIMARY KEY,barber_id INT,week TEXT,amount REAL,paid_at TEXT,by INT,business_id INT NOT NULL DEFAULT 1,UNIQUE(business_id,barber_id,week))'
};
async function relaxUniques() {
  const S = await schema(), st = ['PRAGMA defer_foreign_keys=ON'];
  for (const [t, ddl] of Object.entries(RELAX)) {
    if (S.has('_old_' + t)) continue; // ya se hizo
    const have = [...S.get(t)].filter(Boolean), lost = have.filter(c => !new RegExp('[(,]' + c + ' ').test(ddl));
    if (lost.length) throw new Error(`No se reconstruye ${t}: columnas sin copiar ${lost}`); // nunca se pierde una columna
    const orig = (await one("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", [t])).sql, cols = have.map(c => `"${c}"`).join(',');
    const idx = (await Q("SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL AND name NOT LIKE 'ux\\_%' ESCAPE '\\'", [t])).map(x => x.sql);
    st.push(orig.replace(new RegExp('^CREATE TABLE (IF NOT EXISTS )?"?' + t + '"?', 'i'), `CREATE TABLE _old_${t}`), `INSERT INTO _old_${t}(${cols}) SELECT ${cols} FROM ${t}`,
      `DROP TABLE ${t}`, ddl, `INSERT INTO ${t}(${cols}) SELECT ${cols} FROM _old_${t}`, ...idx);
  }
  if (st.length > 1) await db.batch(st, 'write');
}

const boot = async () => {
  let S = await schema();
  if (!S.has('users')) { await init(); S = await schema(); }
  await migrate(S).catch(e => { if (!/duplicate/i.test(e.message)) throw e; });
  await migrateTenancy(await schema()).catch(e => { if (!/duplicate/i.test(e.message)) throw e; });
  await syncTenancy();
  if (Number((await one('SELECT COUNT(*) n FROM businesses')).n) > 1) await relaxUniques();
};
let ready = boot();
const isReady = () => ready.catch(e => { ready = boot(); throw e; }); // si falla (p. ej. red), el siguiente request reintenta

// Errores: el detalle técnico queda en el registro del servidor; la persona ve un mensaje claro.
// Un error creado con oops() es para mostrarlo tal cual.
const oops = m => Object.assign(new Error(m), { pub: 1 }), GENERIC = 'Algo salió mal en el servidor. Intenta de nuevo.';
const fail = (q, r, e) => { console.error(q.method, q.path, e); if (!r.headersSent) r.status(500).json({ error: e.pub ? e.message : GENERIC }); };
const A = f => (q, r) => f(q, r).catch(e => fail(q, r, e));
const UC = new Map(); // caché de sesión (15 s) para no consultar la base en cada petición
// Cookie t = id.vence.versión.firma. La versión (users.token_ver) se sube al cambiar la clave, al cerrar sesión en todos
// los dispositivos o al desactivar a la persona: las cookies anteriores dejan de servir. Las cookies de antes (sin versión) valen como versión 0.
// La aplicación de Android no usa cookies: manda el mismo valor en "Authorization: Bearer". El soporte (solo lectura) nunca entra por token.
const bearer = q => /^Bearer [\w.-]{10,200}$/.test(q.headers.authorization || '') ? q.headers.authorization.slice(7) : '';
const me = async q => {
  const bt = bearer(q), t = bt || (q.headers.cookie || '').split('; ').find(c => c.startsWith('t='))?.slice(2) || '', p = t.split('.');
  if (p[0] == 's' && p.length == 6) return bt ? undefined : support(p);
  if (p.length < 3 || p.length > 4) return;
  const [id, exp] = p, v = p.length == 4 ? p[2] : '0', s = p.at(-1);
  if (!/^\d+$/.test(id) || !/^\d+$/.test(v) || s !== sig(p.slice(0, -1).join('.')) || +exp < Date.now()) return;
  let c = UC.get(id);
  if (!c || c.t < Date.now()) {
    // Negocio de la sesión: el de su membresía activa (en la fase 3 se podrá elegir entre varios). El rol sale de la membresía.
    const u = await one(`SELECT u.id,u.name,u.must_change,u.token_ver,m.business_id b,m.role mrole FROM users u JOIN memberships m ON m.user_id=u.id AND m.active=1
      JOIN businesses z ON z.id=m.business_id AND z.status IN ('activo','prueba') WHERE u.id=? AND u.active=1 ORDER BY m.business_id LIMIT 1`, [id]); if (!u) return;
    const { token_ver, mrole, ...pub } = u; pub.role = mrole == 'staff' ? 'barbero' : 'admin'; pub.owner = mrole == 'owner' ? 1 : 0;
    UC.set(id, c = { u: pub, v: +token_ver || 0, t: Date.now() + 15e3 });
  }
  return c.v == +v ? c.u : undefined;
};
// Soporte: el superadmin ve el panel de un negocio como su dueño, SOLO LECTURA, por 2 horas. Cookie t = s.superadmin.negocio.vence.versión.firma
const support = async ([, id, b, exp, v, s]) => {
  if (![id, b, exp, v].every(x => /^\d+$/.test(x)) || s !== sig('soporte.' + [id, b, exp, v].join('.')) || +exp < Date.now()) return;
  const u = await one("SELECT u.name,u.token_ver,z.status FROM users u JOIN businesses z ON z.id=? WHERE u.id=? AND u.is_superadmin=1 AND u.active=1", [b, id]);
  if (!u || +u.token_ver != +v || u.status == 'suspendido') return;
  return { id: +id, name: 'Soporte · ' + u.name, role: 'admin', owner: 0, must_change: 0, b: +b, ro: 1 };
};
const supportCookie = (u, b) => { const x = ['s', u.id, b, Date.now() + 2 * 36e5, +u.token_ver || 0].join('.'); return `t=${x}.${sig('soporte.' + x.slice(2))}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=7200`; };
const COOKIE = 'HttpOnly; Secure; SameSite=Strict; Path=/';
const issue = (r, u, v) => { const b = u.id + '.' + (Date.now() + 30 * 864e5) + '.' + (+v || 0), t = b + '.' + sig(b); r.setHeader('Set-Cookie', [`t=${t}; ${COOKIE}; Max-Age=2592000`, HINT]); return t; };
const isApp = q => q.headers['x-client'] == 'app'; // la app recibe su sesión en la respuesta (la guarda en el celular); la web, solo en la cookie
const bye = r => r.setHeader('Set-Cookie', [`t=; ${COOKIE}; Max-Age=0`, 's=; Secure; SameSite=Strict; Path=/; Max-Age=0']);
const revoke = async id => { await db.execute({ sql: 'UPDATE users SET token_ver=COALESCE(token_ver,0)+1 WHERE id=?', args: [id] }); UC.delete(String(id)); };
// Con la clave inicial pendiente de cambio solo se permite lo necesario para cambiarla
const FIRST = new Set(['/api/password', '/api/me', '/api/boot']);
const auth = (q, r, n) => me(q).then(u => {
  if (!(q.u = u)) return r.status(401).set('Set-Cookie', 's=; Secure; SameSite=Strict; Path=/; Max-Age=0').json({ error: 'No autorizado' });
  if (u.must_change && !FIRST.has(q.path)) return r.status(403).json({ error: 'Primero cambia tu clave inicial', must_change: 1 });
  if (u.ro && (q.method != 'GET' || /^\/api\/(sync|push|backup)/.test(q.path))) return r.status(403).json({ error: 'Modo soporte: solo lectura. Para hacer cambios, entra con una cuenta del negocio.' });
  q.b = u.b; n(); // q.b = negocio de la sesión: TODA consulta de datos lo usa; nunca se toma del navegador
}, e => fail(q, r, e));
const adm = (q, r, n) => q.u.role == 'admin' ? n() : r.status(403).json({ error: 'Solo administradores' });
const isA = q => q.u.role == 'admin' ? 1 : 0;

const app = express();
app.disable('x-powered-by');
// La aplicación de Android carga la página desde el celular (origen https://localhost) y llama a este servidor:
// solo esos orígenes, sin cookies (Allow-Credentials no se envía), con la sesión en la cabecera Authorization.
const APP_ORIGINS = new Set(['https://localhost', 'capacitor://localhost', 'http://localhost']);
app.use('/api', (q, r, n) => {
  const o = q.headers.origin; if (!o || !APP_ORIGINS.has(o) || q.path.startsWith('/platform')) return n();
  r.set({ 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Client', 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE', 'Access-Control-Max-Age': '86400', Vary: 'Origin' });
  if (q.method == 'OPTIONS') return r.status(204).end(); n();
});
app.use(express.json({ limit: '100kb' }));
if (!process.env.VERCEL) app.use(express.static('public'));
app.use('/api', (q, r, n) => { r.set('Cache-Control', 'no-store'); n(); }); // datos privados: nunca en caché
app.use((q, r, n) => isReady().then(n, e => fail(q, r, e)));
// Cookie "s" (legible por la página, sin datos): indica que hay sesión, para no consultar /api/boot en visitas públicas
const HINT = 's=1; Secure; SameSite=Strict; Path=/; Max-Age=2592000';

// Límite de intentos: 5 fallos seguidos por usuario o 20 por conexión (IP) en 15 minutos bloquean 15 minutos
const WIN = 15 * 6e4, LIM = { u: 5, ip: 20 };
const ipOf = q => String(q.headers['x-real-ip'] || String(q.headers['x-forwarded-for'] || '').split(',')[0] || q.socket?.remoteAddress || '').trim();
const strike = (key, lim, now) => ({ sql: `INSERT INTO login_attempts(key,n,first,until) VALUES(:k,1,:now,0) ON CONFLICT(key) DO UPDATE SET
  until=CASE WHEN first<:old THEN 0 WHEN n+1>=:lim THEN :now+:win ELSE until END, n=CASE WHEN first<:old THEN 1 ELSE n+1 END, first=CASE WHEN first<:old THEN :now ELSE first END`,
  args: { k: key, now, old: now - WIN, lim, win: WIN } });
app.post('/api/login', A(async (q, r) => {
  const un = String(q.body.username || '').trim().toLowerCase().slice(0, 60), ku = 'u:' + un, ki = 'ip:' + ipOf(q), now = Date.now();
  const lock = await one('SELECT MAX(until) t FROM login_attempts WHERE key IN (?,?)', [ku, ki]);
  if (lock?.t > now) return r.status(429).json({ error: `Demasiados intentos. Espera ${Math.ceil((lock.t - now) / 6e4)} minutos e intenta de nuevo.` });
  const u = await one(`SELECT u.*,m.role mrole FROM users u LEFT JOIN memberships m ON m.id=(SELECT m2.id FROM memberships m2 JOIN businesses z ON z.id=m2.business_id AND z.status IN ('activo','prueba')
    WHERE m2.user_id=u.id AND m2.active=1 ORDER BY m2.business_id LIMIT 1) WHERE u.username=? AND u.active=1`, [un]);
  if (u && !u.mrole) u.pass = DUMMY + 'x'; // sin acceso activo a ningún negocio: se trata como clave incorrecta
  if (!passOk(q.body.password, u?.pass || DUMMY)) { // con usuario inexistente se calcula igual: no revela qué usuarios existen
    await db.batch([strike(ku, LIM.u, now), strike(ki, LIM.ip, now)], 'write'); return r.status(401).json({ error: 'Usuario o clave incorrectos' }); }
  await db.execute({ sql: 'DELETE FROM login_attempts WHERE key=? OR first<?', args: [ku, now - 864e5] }); // también limpia registros de más de un día
  if (String(q.body.password) == DEF_PASS && !u.must_change) await db.execute({ sql: 'UPDATE users SET must_change=1 WHERE id=?', args: [u.id] }); // clave inicial antigua: obliga a cambiarla
  UC.delete(String(u.id)); const tk = issue(r, u, u.token_ver);
  r.json({ id: u.id, name: u.name, role: u.mrole == 'staff' ? 'barbero' : 'admin', ...(isApp(q) && { token: tk }) });
}));
const DEF_PASS = 'cambiar123', DUMMY = hash(cr.randomBytes(9).toString('hex')); // clave inicial de versiones anteriores: quien aún la tenga debe cambiarla
app.put('/api/password', auth, A(async (q, r) => { // cada usuario cambia su propia clave; se cierran sus otras sesiones
  const u = await one('SELECT pass FROM users WHERE id=?', [q.u.id]), cur = String(q.body.current || ''), nw = String(q.body.password || '');
  if (!passOk(cur, u.pass)) return r.status(400).json({ error: 'La clave actual no es correcta' });
  if (nw.length < 6 || nw == DEF_PASS || nw == cur) return r.status(400).json({ error: 'La clave nueva debe tener al menos 6 caracteres y ser distinta de la actual' });
  await db.execute({ sql: 'UPDATE users SET pass=?,must_change=0 WHERE id=?', args: [hash(nw), q.u.id] }); await revoke(q.u.id);
  const v = await one('SELECT token_ver FROM users WHERE id=?', [q.u.id]), tk = issue(r, q.u, v.token_ver); r.json({ ok: 1, ...(isApp(q) && { token: tk }) }); // este dispositivo sigue con sesión
}));
app.post('/api/logout', (q, r) => { bye(r); r.json({}); });
app.post('/api/logout-all', auth, A(async (q, r) => { await revoke(q.u.id); bye(r); r.json({ ok: 1 }); })); // cierra la sesión en todos los dispositivos
app.get('/api/me', auth, (q, r) => r.json(q.u));

// Catálogo por negocio (caché de 10 s por negocio); se invalida al editar precios o el equipo.
// "barbers" = personal (membresía staff activa) del negocio, con su almuerzo.
const CATS = new Map(), STAFF = "SELECT u.id,u.name,m.lunch,m.model FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.business_id=? AND m.role='staff' AND m.active=1 AND u.active=1";
const loadCat = async b => { const [services, products, barbers] = await Promise.all([Q('SELECT * FROM services WHERE business_id=? ORDER BY id', [b]), Q('SELECT * FROM products WHERE business_id=? ORDER BY id', [b]), Q(STAFF + ' ORDER BY u.id', [b])]); return { services, products, barbers: barbers.map(({ model, ...x }) => x) }; };
const catalog = async b => { const c = CATS.get(b); if (c && c.t > Date.now()) return c.v; const v = await loadCat(b); CATS.set(b, { t: Date.now() + 10e3, v }); return v; };
const catReset = b => CATS.delete(b);
// ¿Es este id personal activo del negocio? Todo barber_id que llega del navegador se valida aquí.
const ownBarber = async (b, id) => !!(+id && await one("SELECT 1 x FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.business_id=? AND m.user_id=? AND m.role='staff' AND m.active=1 AND u.active=1", [b, +id]));
const NOT_HERE = r => r.status(404).json({ error: 'No encontrado' });
const view = (q, c) => isA(q) ? c : { services: c.services, products: c.products.map(({ cost, ...x }) => x), barbers: c.barbers.filter(b => b.id == q.u.id) };
app.get('/api/catalog', auth, A(async (q, r) => r.json(view(q, await catalog(q.b)))));
app.get('/api/boot', auth, A(async (q, r) => r.set('Set-Cookie', HINT).json({ u: q.u, biz: await one('SELECT id,slug,name,status FROM businesses WHERE id=?', [q.b]), ...view(q, await catalog(q.b)) }))); // sesión + catálogo en una sola petición
app.put('/api/catalog/:t', auth, adm, A(async (q, r) => {
  const t = q.params.t; if (!['services', 'products'].includes(t)) return r.sendStatus(404);
  const P = t == 'products', ins = P ? 'INSERT INTO products(name,price,active,cost,business_id) VALUES(?,?,?,?,?)' : "INSERT INTO services(name,price,active,duration,kind,business_id) VALUES(?,?,?,?,'corte',?)";
  if (!Array.isArray(q.body.items)) return r.status(400).json({ error: 'Lista inválida' });
  await db.batch(q.body.items.filter(i => i.name).map(i => { const x = P ? +i.cost || 0 : +i.duration || 30; return i.id
    ? { sql: `UPDATE ${t} SET name=?,price=?,active=?,${P ? 'cost' : 'duration'}=? WHERE id=? AND business_id=?`, args: [i.name, i.price, i.active, x, i.id, q.b] }
    : { sql: ins, args: [i.name, i.price, i.active, x, q.b] }; }), 'write');
  catReset(q.b); r.json({ ok: 1 });
}));

// ---- Espejo en tiempo real a Google Sheets vía Apps Script (gratis, sin Google Cloud) ----
// Si falla, el registro ya quedó guardado en Turso. Se envía en segundo plano para no hacer esperar al barbero.
let waitUntil = () => {}; try { waitUntil = require('@vercel/functions').waitUntil; } catch (e) {}
const GU = process.env.GOOGLE_SCRIPT_URL, GP = process.env.GOOGLE_SCRIPT_SECRET;
const ts = () => new Date(Date.now() - 5 * 36e5).toISOString().replace('T', ' ').slice(0, 19);
const ph = p => String(p || '').replace(/\D/g, '');
const gcall = (url, opt) => Promise.race([fetch(url, opt).then(x => x.json()), new Promise((_, j) => setTimeout(() => j(new Error('timeout')), 15000))]);
const mirror = (b, tab, row) => {
  if (!GU || !GP || b != 1) return; // la hoja configurada es la de ÁUREO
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
const UPSERT_CLIENT = "INSERT INTO clients(business_id,name,phone) VALUES(?,?,?) ON CONFLICT(business_id,phone) DO UPDATE SET name=COALESCE(NULLIF(excluded.name,''),name)";
const client = async (b, n, p) => { // cada negocio tiene sus propios clientes, aunque compartan celular
  p = String(p || '').replace(/\D/g, '');
  if (!p) return n ? Number((await db.execute({ sql: 'INSERT INTO clients(business_id,name) VALUES(?,?)', args: [b, n] })).lastInsertRowid) : null; // solo nombre, sin celular
  if (p.length == 10) p = '57' + p;
  const had = await one('SELECT id FROM clients WHERE business_id=? AND phone=?', [b, p]);
  await db.execute({ sql: UPSERT_CLIENT, args: [b, n || '', p] });
  if (!had) mirror(b, 'Clientes', [ts(), n || '', p]);
  return had ? had.id : (await one('SELECT id FROM clients WHERE business_id=? AND phone=?', [b, p])).id;
};
const PAYS = ['efectivo', 'nequi', 'daviplata', 'tarjeta', 'transferencia'], pay = x => PAYS.includes(x) ? x : 'efectivo';
const phone = p => { p = String(p || '').replace(/\D/g, ''); return p ? (p.length == 10 ? '57' + p : p) : null; };
app.post('/api/cuts', auth, A(async (q, r) => {
  const b = q.body, cat = await catalog(q.b), s = cat.services.find(x => x.id == b.service_id && x.kind == 'corte' && x.active);
  if (!s) return r.status(400).json({ error: 'Servicio inválido' });
  const bid = isA(q) ? (+b.barber_id || q.u.id) : q.u.id;
  if (bid != q.u.id && !(await ownBarber(q.b, bid))) return r.status(400).json({ error: 'Ese barbero no es de este negocio' });
  const ex = n => cat.services.find(x => x.kind == 'extra' && x.name == n)?.price || 0;
  const price = s.price + (b.beard ? ex('Barba') : 0) + (b.mask ? ex('Mascarilla') : 0); // precio calculado en servidor
  if (b.appt_id) { // "Atender": el cliente sale de la cita y la cita queda atendida
    const ap = await one("SELECT a.id,a.client_id,c.name,c.phone FROM appointments a LEFT JOIN clients c ON c.id=a.client_id WHERE a.id=? AND a.business_id=? AND a.status='pendiente' AND (?=1 OR a.barber_id=?)", [b.appt_id, q.b, isA(q), q.u.id]);
    if (!ap) return r.status(400).json({ error: 'La cita ya no está pendiente' });
    const res = await db.batch([{ sql: 'INSERT INTO cuts(business_id,barber_id,client_id,service_id,beard,mask,price,appt_id,pay) VALUES(?,?,?,?,?,?,?,?,?)', args: [q.b, bid, ap.client_id, s.id, b.beard ? 1 : 0, b.mask ? 1 : 0, price, ap.id, pay(b.pay)] },
      { sql: "UPDATE appointments SET status='atendida' WHERE id=?", args: [ap.id] }], 'write');
    const id = Number(res[0].lastInsertRowid);
    mirror(q.b, 'Cortes', [ts(), id, cat.barbers.find(x => x.id == bid)?.name || '', ap.name || '', ap.phone || '', s.name, b.beard ? 'Sí' : 'No', b.mask ? 'Sí' : 'No', price]);
    return r.json({ id, price });
  }
  const p = phone(b.phone);
  if (p && !b.consent) return r.status(400).json({ error: 'Falta la autorización del cliente para guardar sus datos' });
  const ins = { sql: 'INSERT INTO cuts(business_id,barber_id,client_id,service_id,beard,mask,price,pay) VALUES(?,?,(SELECT id FROM clients WHERE business_id=? AND phone=?),?,?,?,?,?)', args: [q.b, bid, q.b, p, s.id, b.beard ? 1 : 0, b.mask ? 1 : 0, price, pay(b.pay)] };
  const res = await db.batch(p ? [{ sql: 'SELECT id FROM clients WHERE business_id=? AND phone=?', args: [q.b, p] },
    { sql: UPSERT_CLIENT, args: [q.b, b.name || '', p] },
    { sql: 'UPDATE clients SET consent_at=COALESCE(consent_at,?),consent_v=COALESCE(consent_v,?) WHERE business_id=? AND phone=?', args: [ts(), POL_V, q.b, p] }, ins] : [ins], 'write');
  const id = Number(res[res.length - 1].lastInsertRowid);
  if (p && !res[0].rows.length) mirror(q.b, 'Clientes', [ts(), b.name || '', p]);
  mirror(q.b, 'Cortes', [ts(), id, cat.barbers.find(x => x.id == bid)?.name || '', b.name || '', p || '', s.name, b.beard ? 'Sí' : 'No', b.mask ? 'Sí' : 'No', price]);
  r.json({ id, price });
}));
app.post('/api/sales', auth, A(async (q, r) => {
  const b = q.body, cat = await catalog(q.b), p = cat.products.find(x => x.id == b.product_id && x.active), n = Math.max(1, +b.qty || 1);
  if (!p) return r.status(400).json({ error: 'Producto inválido' });
  const bid = isA(q) ? (+b.barber_id || q.u.id) : q.u.id;
  if (bid != q.u.id && !(await ownBarber(q.b, bid))) return r.status(400).json({ error: 'Ese barbero no es de este negocio' });
  const i = await db.execute({ sql: 'INSERT INTO sales(business_id,barber_id,product_id,qty,unit_price,unit_cost,total,pay) VALUES(?,?,?,?,?,?,?,?)', args: [q.b, bid, p.id, n, p.price, p.cost || 0, p.price * n, pay(b.pay)] }), id = Number(i.lastInsertRowid);
  mirror(q.b, 'Ventas', [ts(), id, cat.barbers.find(x => x.id == bid)?.name || '', p.name, n, p.price, p.price * n]);
  r.json({ id, total: p.price * n });
}));

// ---- Deshacer un registro: el barbero solo los suyos del día; el administrador cualquiera ----
for (const [t, tab] of [['cuts', 'Cortes'], ['sales', 'Ventas']]) app.delete(`/api/${t}/:id`, auth, A(async (q, r) => {
  const x = await one(`SELECT * FROM ${t} WHERE id=? AND business_id=? AND (?=1 OR (barber_id=? AND substr(created_at,1,10)=?))`, [q.params.id, q.b, isA(q), q.u.id, today()]);
  if (!x) return r.status(403).json({ error: 'Solo puedes deshacer tus registros de hoy. Pide al administrador corregirlo.' });
  await db.batch([{ sql: `DELETE FROM ${t} WHERE id=?`, args: [x.id] }, ...(x.appt_id ? [{ sql: "UPDATE appointments SET status='pendiente' WHERE id=? AND business_id=? AND status='atendida'", args: [x.appt_id, q.b] }] : [])], 'write');
  mirror(tab, [ts(), x.id, 'ANULADO por ' + q.u.name, '', '', '', '', '', -(x.price ?? x.total)]); r.json({ ok: 1 });
}));
app.put('/api/appointments/:id', auth, A(async (q, r) => { // atendida / no vino / volver a pendiente
  const s = q.body.status; if (!['pendiente', 'atendida', 'no_vino'].includes(s)) return r.status(400).json({ error: 'Estado inválido' });
  const i = await db.execute({ sql: "UPDATE appointments SET status=? WHERE id=? AND business_id=? AND status!='cancelada' AND (?=1 OR barber_id=?)", args: [s, q.params.id, q.b, isA(q), q.u.id] });
  r.json({ ok: i.rowsAffected });
}));
// Todo lo de un día en una consulta: registros, citas, totales por barbero y comparación semanal
app.get('/api/day', auth, A(async (q, r) => {
  const d = /^\d{4}-\d\d-\d\d$/.test(q.query.date || '') ? q.query.date : today(), u = isA(q) ? null : q.u.id, p = { f: d + ' 00:00:00', t: d + ' 23:59:59', u, b: q.b };
  const ws = mon(d), wp = { f: ws + ' 00:00:00', t: d + ' 23:59:59', pf: addD(ws, -7) + ' 00:00:00', pt: addD(d, -7) + ' 23:59:59', u, b: q.b };
  const [cuts, sales, busy, appts, wk] = await Promise.all([
    Q(`SELECT c.id,c.pay,substr(c.created_at,12,5) t,c.barber_id bid,u.name barber,s.name service,c.beard,c.mask,c.price,cl.name client,c.appt_id FROM cuts c JOIN users u ON u.id=c.barber_id JOIN services s ON s.id=c.service_id LEFT JOIN clients cl ON cl.id=c.client_id WHERE c.business_id=:b AND c.created_at BETWEEN :f AND :t AND (:u IS NULL OR c.barber_id=:u) ORDER BY c.id DESC`, p),
    Q(`SELECT x.id,x.pay,substr(x.created_at,12,5) t,x.barber_id bid,u.name barber,pr.name product,x.qty,x.total FROM sales x JOIN users u ON u.id=x.barber_id JOIN products pr ON pr.id=x.product_id WHERE x.business_id=:b AND x.created_at BETWEEN :f AND :t AND (:u IS NULL OR x.barber_id=:u) ORDER BY x.id DESC`, p),
    Q("SELECT e.barber_id bid,u.name barber,e.s,e.e FROM ext_busy e JOIN users u ON u.id=e.barber_id JOIN memberships m ON m.user_id=e.barber_id AND m.business_id=? AND m.role='staff' WHERE e.s<? AND e.e>? AND (?=1 OR e.barber_id=?) ORDER BY e.s", [q.b, d + 'T24:00', d + 'T00:00', isA(q), q.u.id]),
    Q(`SELECT a.id,a.starts_at,COALESCE(a.dur,30) dur,a.status,a.notes,a.token,a.barber_id bid,u.name barber,c.name client,c.phone,a.svc,a.beard,a.mask FROM appointments a JOIN users u ON u.id=a.barber_id LEFT JOIN clients c ON c.id=a.client_id WHERE a.business_id=? AND substr(a.starts_at,1,10)=? AND a.status!='cancelada' AND (?=1 OR a.barber_id=?) ORDER BY a.starts_at`, [q.b, d, isA(q), q.u.id]),
    one(`SELECT (SELECT COALESCE(SUM(price),0) FROM cuts WHERE business_id=:b AND created_at BETWEEN :f AND :t AND (:u IS NULL OR barber_id=:u))+(SELECT COALESCE(SUM(total),0) FROM sales WHERE business_id=:b AND created_at BETWEEN :f AND :t AND (:u IS NULL OR barber_id=:u)) cur,
      (SELECT COALESCE(SUM(price),0) FROM cuts WHERE business_id=:b AND created_at BETWEEN :pf AND :pt AND (:u IS NULL OR barber_id=:u))+(SELECT COALESCE(SUM(total),0) FROM sales WHERE business_id=:b AND created_at BETWEEN :pf AND :pt AND (:u IS NULL OR barber_id=:u)) prev`, wp)]);
  r.json({ date: d, cuts, sales, appts, busy, wk });
}));
app.get('/api/clients/:id', auth, adm, A(async (q, r) => {
  const [c, cuts, appts] = await Promise.all([one('SELECT * FROM clients WHERE id=? AND business_id=?', [q.params.id, q.b]),
    Q('SELECT c.created_at,s.name service,c.beard,c.mask,c.price,u.name barber FROM cuts c JOIN services s ON s.id=c.service_id JOIN users u ON u.id=c.barber_id WHERE c.client_id=? AND c.business_id=? ORDER BY c.id DESC LIMIT 50', [q.params.id, q.b]),
    Q("SELECT a.starts_at,a.status,u.name barber FROM appointments a JOIN users u ON u.id=a.barber_id WHERE a.client_id=? AND a.business_id=? ORDER BY a.starts_at DESC LIMIT 20", [q.params.id, q.b])]);
  if (!c) return r.status(404).json({ error: 'Cliente no encontrado' }); r.json({ ...c, cuts, appts });
}));
app.get('/api/users', auth, adm, A(async (q, r) => r.json(await Q(`SELECT u.id,u.name,u.username,CASE m.role WHEN 'staff' THEN 'barbero' ELSE 'admin' END role,m.role=='owner' owner,(m.active AND u.active) active,u.email
  FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.business_id=? ORDER BY m.role='staff',u.name`, [q.b]))));

// ---- Reportes y proyecciones (barbero: solo lo suyo) ----
const fit = y => { // regresión lineal simple sobre valores mensuales
  const n = y.length; if (n < 2) return () => y[0] || 0;
  const mx = (n - 1) / 2, my = y.reduce((a, b) => a + b) / n; let a = 0, c = 0;
  y.forEach((v, i) => { a += (i - mx) * (v - my); c += (i - mx) ** 2; });
  return k => Math.max(0, my + a / c * (k - mx));
};
async function proj(b, u) {
  const m = (await Q(`SELECT m,SUM(n) n,SUM(r) r FROM(SELECT substr(created_at,1,7) m,1 n,price r,barber_id x FROM cuts WHERE business_id=:b UNION ALL SELECT substr(created_at,1,7),0,total,barber_id FROM sales WHERE business_id=:b) WHERE :u IS NULL OR x=:u GROUP BY m ORDER BY m DESC LIMIT 7`, { u, b })).reverse();
  const cur = new Date(Date.now() - 5 * 36e5).toISOString().slice(0, 7), part = m.length > 1 && m[m.length - 1].m == cur;
  if (part) m.pop(); // el mes en curso está incompleto: no entra a la regresión
  const fr = fit(m.map(x => x.r)), fn = fit(m.map(x => x.n)), base = m.length - 1 + (part ? 1 : 0);
  return { meses: m.length, p: [1, 3, 6].map(k => ({ k, cuts: Math.round(fn(base + k)), rev: Math.round(fr(base + k)) })) };
}
app.get('/api/stats', auth, A(async (q, r) => {
  const u = isA(q) ? null : q.u.id, p = { f: q.query.from + ' 00:00:00', t: q.query.to + ' 23:59:59', u, b: q.b }, W = 'business_id=:b AND created_at BETWEEN :f AND :t';
  const days = Math.max(1, Math.round((Date.parse(q.query.to) - Date.parse(q.query.from)) / 864e5) + 1), pv = { f: addD(q.query.from, -days) + ' 00:00:00', t: addD(q.query.from, -1) + ' 23:59:59', u, b: q.b };
  const U_ = '(:u IS NULL OR barber_id=:u)', TOT = `(SELECT COALESCE(SUM(price),0) FROM cuts WHERE ${W} AND ${U_})+(SELECT COALESCE(SUM(total),0) FROM sales WHERE ${W} AND ${U_})`;
  const ext = q.query.lite ? [] : [
    one(`SELECT ${TOT} rev,(SELECT COUNT(*) FROM cuts WHERE ${W} AND ${U_}) cuts`, pv), // periodo anterior de igual duración
    Q(`SELECT s.name,COUNT(*) n,SUM(c.price) rev FROM cuts c JOIN services s ON s.id=c.service_id WHERE c.business_id=:b AND c.created_at BETWEEN :f AND :t AND (:u IS NULL OR c.barber_id=:u) GROUP BY s.id ORDER BY rev DESC`, p),
    Q(`SELECT pay,SUM(v) total FROM(SELECT COALESCE(pay,'efectivo') pay,price v FROM cuts WHERE ${W} AND ${U_} UNION ALL SELECT COALESCE(pay,'efectivo'),total FROM sales WHERE ${W} AND ${U_}) GROUP BY pay ORDER BY total DESC`, p),
    one(`SELECT SUM(status='no_vino') ns,SUM(status IN('atendida','no_vino')) n FROM appointments WHERE business_id=:b AND starts_at BETWEEN substr(:f,1,10) AND substr(:t,1,10)||'T23:59' AND (:u IS NULL OR barber_id=:u)`, p),
    Q(`SELECT w,SUM(v) rev FROM(SELECT date(created_at,'weekday 0','-6 days') w,price v FROM cuts WHERE business_id=:b AND created_at>=:w0 AND ${U_} UNION ALL SELECT date(created_at,'weekday 0','-6 days'),total FROM sales WHERE business_id=:b AND created_at>=:w0 AND ${U_}) GROUP BY w ORDER BY w`, { u, b: q.b, w0: addD(mon(today()), -49) })];
  const [per, c, pr, prev, svc, pays, ns, weeks] = await Promise.all([
    Q(`SELECT u.id,u.name,
      (SELECT COUNT(*) FROM cuts WHERE barber_id=u.id AND ${W}) cuts,
      (SELECT COALESCE(SUM(price),0) FROM cuts WHERE barber_id=u.id AND ${W}) cut_rev,
      (SELECT COALESCE(SUM(total),0) FROM sales WHERE barber_id=u.id AND ${W}) sales_rev
      FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.business_id=:b AND m.role='staff' AND (:u IS NULL OR u.id=:u)`, p),
    one(`SELECT COUNT(DISTINCT client_id) n FROM cuts WHERE ${W} AND (:u IS NULL OR barber_id=:u)`, p),
    q.query.lite ? null : proj(q.b, u), ...ext]);
  r.json({ per, clients: c.n, proj: pr, prev, svc, pays, ns, weeks });
}));

app.get('/api/clients', auth, adm, A(async (q, r) => r.json(await Q(
  'SELECT c.*,(SELECT MAX(created_at) FROM cuts WHERE client_id=c.id) last,(SELECT COUNT(*) FROM cuts WHERE client_id=c.id) visits FROM clients c WHERE c.business_id=? ORDER BY c.id', [q.b]))));

// ---- Semana (lunes a domingo): renta de silla y comisión de productos ----
const today = () => new Date(Date.now() - 5 * 36e5).toISOString().slice(0, 10);
const addD = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const mon = d => addD(d, -((new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7));
const MIN = { slot_min: 5, horizon_days: 1, cancel_min: 0 }; // pisos: intervalo 0 dejaría el cálculo de horas en un ciclo sin fin
const NUM = { rent_weekly: 200000, commission_pct: 10, split_pct: 60, slot_min: 30, horizon_days: 14, notice_min: 60, max_pending: 2, lunch_min: 60, cancel_min: 120 }, STR = ['biz_name', 'biz_nit', 'biz_email', 'biz_phone', 'biz_addr'];
const STR_DEF = { biz_addr: 'Carrera 30 #80-36, Belén La Palma, Medellín' }; // dirección de ÁUREO mientras en Ajustes › Negocio no haya otra
const CFS = new Map(); // caché de ajustes por negocio (10 s)
const cfgGet = async b => {
  const k = +b || 1, h = CFS.get(k); if (h && h.t > Date.now()) return h.v;
  const c = Object.fromEntries((await Q('SELECT key,value FROM business_settings WHERE business_id=?', [k])).map(x => [x.key, x.value]));
  const v = { ...Object.fromEntries(Object.entries(NUM).map(([n, d]) => { const x = c[n] != null && c[n] !== '' && isFinite(c[n]) ? +c[n] : d; return [n, n in MIN && x < MIN[n] ? d : x]; })), ...Object.fromEntries(STR.map(n => [n, c[n] || (k == 1 && STR_DEF[n]) || ''])) };
  CFS.set(k, { t: Date.now() + 10e3, v }); return v;
};
app.get('/api/settings', auth, adm, A(async (q, r) => r.json({ ...(await cfgGet(q.b)), models: (await Q(STAFF, [q.b])).map(({ id, name, model }) => ({ id, name, model })) })));
app.put('/api/settings', auth, adm, A(async (q, r) => {
  const v = [...Object.keys(NUM).filter(k => q.body[k] != null).map(k => [k, Math.min(k.endsWith('_pct') ? 100 : 1e9, Math.max(MIN[k] || 0, +q.body[k] || NUM[k]))]), ...STR.filter(k => q.body[k] != null).map(k => [k, String(q.body[k]).trim().slice(0, 120)])];
  const old = q.b == 1; // ÁUREO también guarda en las tablas anteriores: volver a una versión anterior no pierde cambios
  await db.batch([...v.map(([k, x]) => ({ sql: 'INSERT INTO business_settings(business_id,key,value) VALUES(?,?,?) ON CONFLICT(business_id,key) DO UPDATE SET value=excluded.value', args: [q.b, k, x] })),
    ...(old ? v.map(([k, x]) => ({ sql: 'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', args: [k, x] })) : []),
    ...(Array.isArray(q.body.models) ? q.body.models : []).flatMap(m => { const md = m.model == 'split' ? 'split' : 'silla';
      return [{ sql: "UPDATE memberships SET model=? WHERE user_id=? AND business_id=? AND role='staff'", args: [md, +m.id, q.b] },
        ...(old ? [{ sql: "UPDATE users SET model=? WHERE id=? AND role='barbero'", args: [md, +m.id] }] : [])]; })], 'write');
  CFS.delete(q.b); r.json({ ok: 1 });
}));
app.get('/api/week', auth, A(async (q, r) => {
  const u = isA(q) ? null : q.u.id, st = mon(/^\d{4}-\d\d-\d\d$/.test(q.query.start || '') ? q.query.start : today()), p = { f: st + ' 00:00:00', t: addD(st, 6) + ' 23:59:59', u, b: q.b }, W = 'business_id=:b AND created_at BETWEEN :f AND :t';
  const [rows, cfg, items, paid] = await Promise.all([
    Q(`SELECT u.id,u.name,m.model,
      (SELECT COUNT(*) FROM cuts WHERE barber_id=u.id AND ${W}) cuts,
      (SELECT COALESCE(SUM(price),0) FROM cuts WHERE barber_id=u.id AND ${W}) cut_rev,
      (SELECT COALESCE(SUM(qty),0) FROM sales WHERE barber_id=u.id AND ${W}) units,
      (SELECT COALESCE(SUM((unit_price-unit_cost)*qty),0) FROM sales WHERE barber_id=u.id AND ${W}) profit
      FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.business_id=:b AND m.role='staff' AND m.active=1 AND u.active=1 AND (:u IS NULL OR u.id=:u)`, p),
    cfgGet(q.b),
    u ? Q(`SELECT p.name,SUM(s.qty) qty,SUM((s.unit_price-s.unit_cost)*s.qty) profit FROM sales s JOIN products p ON p.id=s.product_id WHERE s.business_id=:b AND s.barber_id=:u AND s.created_at BETWEEN :f AND :t GROUP BY p.id`, p) : [],
    Q('SELECT barber_id,amount,paid_at FROM payouts WHERE business_id=? AND week=? AND (? IS NULL OR barber_id=?)', [q.b, st, u, u])]);
  r.json({ start: st, rent: cfg.rent_weekly, pct: cfg.commission_pct, split: cfg.split_pct, items, rows: rows.map(x => {
    const commission = Math.round(x.profit * cfg.commission_pct / 100), sp = x.model == 'split', share = sp ? Math.round(x.cut_rev * cfg.split_pct / 100) : 0;
    const pd = paid.find(z => z.barber_id == x.id);
    return { ...x, commission, share, paid: pd || null, net: sp ? share + commission : Math.max(0, x.cut_rev + commission - cfg.rent_weekly) }; // porcentaje: sin renta; silla: se resta la renta
  }) });
}));

app.post('/api/payouts', auth, adm, A(async (q, r) => { // marcar la semana de un barbero como pagada (o deshacer)
  const b = q.body; if (!/^\d{4}-\d\d-\d\d$/.test(b.week || '')) return r.status(400).json({ error: 'Falta la semana' });
  const w = mon(b.week), bid = +b.barber_id; if (!bid) return r.status(400).json({ error: 'Falta el barbero' });
  if (b.undo) await db.execute({ sql: 'DELETE FROM payouts WHERE business_id=? AND barber_id=? AND week=?', args: [q.b, bid, w] });
  else { // se puede marcar a quien ya no esté activo (semanas anteriores), pero siempre del mismo negocio
    if (!(await one("SELECT 1 x FROM memberships WHERE business_id=? AND user_id=? AND role='staff'", [q.b, bid]))) return r.status(400).json({ error: 'Ese barbero no es de este negocio' });
    await db.execute({ sql: 'INSERT INTO payouts(business_id,barber_id,week,amount,paid_at,by) VALUES(?,?,?,?,?,?) ON CONFLICT(business_id,barber_id,week) DO UPDATE SET amount=excluded.amount,paid_at=excluded.paid_at,by=excluded.by', args: [q.b, bid, w, +b.amount || 0, ts(), q.u.id] }); }
  r.json({ ok: 1 });
}));

// ---- Ausencias y festivos: barber_id NULL = toda la barbería; sin hora = día completo ----
const offOf = async (b, bid, date) => Q('SELECT start,"end" AS e FROM timeoff WHERE business_id=? AND date=? AND (barber_id IS NULL OR barber_id=?)', [b, date, bid]);
app.get('/api/timeoff', auth, A(async (q, r) => r.json(await Q('SELECT t.id,t.barber_id bid,u.name barber,t.date,t.start,t."end" AS "end",t.note FROM timeoff t LEFT JOIN users u ON u.id=t.barber_id WHERE t.business_id=? AND t.date>=? AND (?=1 OR t.barber_id IS NULL OR t.barber_id=?) ORDER BY t.date,t.start', [q.b, today(), isA(q), q.u.id]))));
app.post('/api/timeoff', auth, A(async (q, r) => {
  const b = q.body, bid = isA(q) ? (+b.barber_id || null) : q.u.id, tm = x => /^\d\d:\d\d$/.test(x || '') ? x : null, st = tm(b.start), en = tm(b.end);
  if (!/^\d{4}-\d\d-\d\d$/.test(b.date || '') || b.date < today()) return r.status(400).json({ error: 'Elige un día de hoy en adelante' });
  if ((st || en) && !(st && en && st < en)) return r.status(400).json({ error: 'Revisa las horas: desde debe ser antes de hasta' });
  if (bid && bid != q.u.id && !(await ownBarber(q.b, bid))) return r.status(400).json({ error: 'Ese barbero no es de este negocio' });
  if (!st && await one('SELECT 1 x FROM timeoff WHERE business_id=? AND date=? AND start IS NULL AND barber_id IS ?', [q.b, b.date, bid])) return r.json({ ok: 1, pend: 0 });
  await db.execute({ sql: 'INSERT INTO timeoff(business_id,barber_id,date,start,"end",note,by) VALUES(?,?,?,?,?,?,?)', args: [q.b, bid, b.date, st, en, String(b.note || '').trim().slice(0, 60), q.u.id] });
  const pend = await one(`SELECT COUNT(*) n FROM appointments WHERE business_id=? AND status='pendiente' AND substr(starts_at,1,10)=? AND (? IS NULL OR barber_id=?)${st ? " AND substr(starts_at,12,5)<? AND time(starts_at,'+'||COALESCE(dur,30)||' minutes')>?" : ''}`, [q.b, b.date, bid, bid, ...(st ? [en, st] : [])]);
  r.json({ ok: 1, pend: pend.n }); // citas que ya estaban en ese tiempo: hay que avisarles
}));
app.delete('/api/timeoff/:id', auth, A(async (q, r) => {
  const i = await db.execute({ sql: 'DELETE FROM timeoff WHERE id=? AND business_id=? AND (?=1 OR barber_id=?)', args: [q.params.id, q.b, isA(q), q.u.id] });
  r.json({ ok: i.rowsAffected });
}));

// ---- Reservas públicas (reglas editables en Ajustes) ----
const POL_V = 1; // versión de la política de privacidad aceptada
const hm = t => { const [h, m] = String(t || '').split(':'); return +h * 60 + (+m || 0); }, fm = n => String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');
const ex2 = (c, n, d) => c.services.find(x => x.kind == 'extra' && x.name == n)?.duration || d;
const svcDur = (c, s, b, m) => (s.duration || 30) + (b ? ex2(c, 'Barba', 15) : 0) + (m ? ex2(c, 'Mascarilla', 10) : 0);
const inRange = (d, g) => /^\d{4}-\d\d-\d\d$/.test(d || '') && d >= today() && d <= addD(today(), g.horizon_days);
const minsTo = st => (Date.parse(st + ':00Z') - (Date.now() - 5 * 36e5)) / 6e4;
// Las citas y el calendario personal del barbero bloquean en todos los negocios donde trabaje (no puede estar en dos sitios).
async function freeSlots(bz, b, date, d, g, skip = 0) { // bz = negocio; b = {id, lunch}; skip = cita que se está moviendo
  const wd = new Date(date + 'T00:00:00Z').getUTCDay();
  const [av, off, ap, ext] = await Promise.all([Q('SELECT start,"end" AS e FROM availability WHERE business_id=? AND barber_id=? AND weekday=?', [bz, b.id, wd]), offOf(bz, b.id, date),
    Q("SELECT starts_at,COALESCE(dur,30) dur FROM appointments WHERE barber_id=? AND status='pendiente' AND substr(starts_at,1,10)=? AND id!=?", [b.id, date, skip]), extBusy(b.id, date)]);
  if (off.some(o => !o.start)) return []; // día bloqueado completo
  const busy = ap.map(a => { const t = hm(a.starts_at.slice(11, 16)); return [t, t + a.dur]; }), n = new Date(Date.now() - 5 * 36e5), out = [];
  for (const o of off) busy.push([hm(o.start), hm(o.e)]);
  busy.push(...ext); // eventos del calendario personal
  if (b.lunch) busy.push([hm(b.lunch), hm(b.lunch) + g.lunch_min]); // almuerzo bloqueado todos los días
  const min = date == today() ? n.getUTCHours() * 60 + n.getUTCMinutes() + g.notice_min : -1;
  const step = Math.max(5, g.slot_min || 30); // nunca 0: evita un ciclo sin fin
  for (const w of av) for (let t = hm(w.start); t + d <= hm(w.e) && t < 1440; t += step) if (t >= min && !busy.some(([a, e]) => t < e && t + d > a)) out.push(t);
  return out;
}
const BIZ = new Map(); // slug → negocio (60 s)
const bizBySlug = async slug => { const k = String(slug || 'aureo').toLowerCase().slice(0, 60), h = BIZ.get(k); if (h && h.t > Date.now()) return h.v;
  const v = await one("SELECT id,slug,name FROM businesses WHERE slug=? AND status IN ('activo','prueba')", [k]) || null; BIZ.set(k, { t: Date.now() + 6e4, v }); return v; };
const pub = (q, r, n) => bizBySlug(q.query.b || q.body?.b).then(z => z ? (q.b = z.id, q.biz = z, n()) : r.status(404).json({ error: 'Este negocio no existe o no está activo' }), e => fail(q, r, e));
app.get('/api/public/info', pub, A(async (q, r) => {
  const [c, g, av, off, hrs] = await Promise.all([catalog(q.b), cfgGet(q.b), Q('SELECT DISTINCT barber_id b,weekday w FROM availability WHERE business_id=?', [q.b]), Q('SELECT DISTINCT COALESCE(barber_id,0) b,date d FROM timeoff WHERE business_id=? AND start IS NULL AND date>=?', [q.b, today()]),
    Q(`SELECT a.weekday w,MIN(a.start) s,MAX(a."end") e FROM availability a JOIN (${STAFF}) x ON x.id=a.barber_id WHERE a.business_id=? GROUP BY a.weekday`, [q.b, q.b])]);
  const open = {}; for (const x of av) (open[x.b] = open[x.b] || []).push(x.w); // días que trabaja cada barbero
  // información pública: la CDN de Vercel la sirve en caché sin despertar la función
  r.set('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=300').json({ services: c.services.filter(x => x.kind == 'corte' && x.active).map(({ id, name, price, duration }) => ({ id, name, price, dur: duration || 30 })),
    extras: Object.fromEntries(c.services.filter(x => x.kind == 'extra').map(x => [x.name, x.price])), xdur: Object.fromEntries(c.services.filter(x => x.kind == 'extra').map(x => [x.name, x.duration || 0])),
    barbers: c.barbers.map(({ id, name }) => ({ id, name, open: open[id] || [] })), off, cancel: g.cancel_min, hrs: Object.fromEntries(hrs.map(x => [x.w, [x.s, x.e]])), // horario de la barbería por día (0 = domingo)
    days: g.horizon_days, wa: q.b == 1 ? process.env.SHOP_WHATSAPP || '' : ph(g.biz_phone), slug: q.biz.slug, biz: { name: g.biz_name, nit: g.biz_nit, email: g.biz_email, phone: g.biz_phone, addr: g.biz_addr } });
}));
// Instalación en la pantalla de inicio (iPhone y Android): cada negocio con su nombre y su enlace. ÁUREO usa el manifiesto fijo.
app.get('/api/public/manifest', pub, (q, r) => { const z = q.biz, home = z.slug == 'aureo' ? '/' : '/b/' + z.slug, ic = z.slug == 'aureo' ? 'icon' : 'app-icon';
  r.type('application/manifest+json').set('Cache-Control', 'public, max-age=0, s-maxage=300').send(JSON.stringify({ id: home, name: z.name, short_name: z.name.slice(0, 14), lang: 'es-CO',
    start_url: home, scope: home, display: 'standalone', background_color: '#2b2e30', theme_color: '#2b2e30',
    icons: [{ src: `/${ic}-192.png`, sizes: '192x192', type: 'image/png' }, { src: `/${ic}-512.png`, sizes: '512x512', type: 'image/png', purpose: 'any maskable' }] })); });
app.get('/api/public/slots', pub, A(async (q, r) => {
  const { barber, date, beard, mask, service, t } = q.query;
  const a = t ? await one("SELECT id,business_id,barber_id,COALESCE(dur,30) dur FROM appointments WHERE token=? AND status='pendiente'", [String(t)]) : null; if (t && !a) return r.json({ slots: [] });
  const bz = a ? a.business_id : q.b, [g, c] = await Promise.all([cfgGet(bz), catalog(bz)]); if (!inRange(date, g)) return r.json({ slots: [] });
  let list, d, skip = 0;
  if (a) { list = c.barbers.filter(b => b.id == a.barber_id); d = a.dur; skip = a.id; }
  else { const s = c.services.find(x => x.id == service && x.kind == 'corte' && x.active); if (!s) return r.json({ slots: [] }); list = c.barbers.filter(b => !+barber || b.id == +barber); d = svcDur(c, s, +beard, +mask); }
  const sets = await Promise.all(list.map(b => freeSlots(bz, b, date, d, g, skip)));
  r.json({ slots: [...new Set(sets.flat())].sort((a, b) => a - b).map(fm) });
}));
app.post('/api/public/book', pub, A(async (q, r) => {
  const b = q.body; if (b.hp) return r.json({ ok: 1 }); // campo trampa anti-bots
  const [c, g] = await Promise.all([catalog(q.b), cfgGet(q.b)]), s = c.services.find(x => x.id == b.service_id && x.kind == 'corte' && x.active), p = phone(b.phone), name = String(b.name || '').trim().slice(0, 60);
  if (!s || !inRange(b.date, g) || !/^\d\d:\d\d$/.test(b.time || '')) return r.status(400).json({ error: 'Datos de la cita inválidos' });
  if (!b.consent) return r.status(400).json({ error: 'Debes autorizar el tratamiento de tus datos' });
  if (!p || p.length < 12 || name.length < 2) return r.status(400).json({ error: 'Escribe tu nombre y un celular válido' });
  const pend = await one("SELECT COUNT(*) n FROM appointments a JOIN clients c ON c.id=a.client_id WHERE a.business_id=? AND c.business_id=? AND c.phone=? AND a.status='pendiente' AND a.starts_at>=?", [q.b, q.b, p, today()]);
  if (pend.n >= g.max_pending) return r.status(429).json({ error: 'Ya tienes ' + g.max_pending + ' citas pendientes. Escríbenos para cambiarlas.' });
  const d = svcDur(c, s, +b.beard, +b.mask), t = hm(b.time), start = b.date + 'T' + b.time, free = [];
  for (const x of c.barbers.filter(x => !+b.barber || x.id == +b.barber)) if ((await freeSlots(q.b, x, b.date, d, g)).includes(t)) free.push(x);
  const cid = await client(q.b, name, p), what = s.name + (b.beard ? ' + barba' : '') + (b.mask ? ' + mascarilla' : ''), token = cr.randomBytes(12).toString('base64url');
  for (const x of free) { // el INSERT condicional evita que dos clientes tomen la misma hora
    const i = await db.execute({ sql: `INSERT INTO appointments(business_id,barber_id,client_id,starts_at,dur,notes,token,svc,beard,mask) SELECT :z,:b,:c,:s,:d,:n,:k,:sv,:bd,:m WHERE NOT EXISTS(SELECT 1 FROM appointments a WHERE a.barber_id=:b AND a.status='pendiente' AND datetime(a.starts_at)<datetime(:e) AND datetime(a.starts_at,'+'||COALESCE(a.dur,30)||' minutes')>datetime(:s))`,
      args: { z: q.b, b: x.id, c: cid, s: start, d, n: 'Web · ' + what, k: token, sv: s.id, bd: b.beard ? 1 : 0, m: b.mask ? 1 : 0, e: b.date + 'T' + fm(t + d) } });
    if (i.rowsAffected) {
      await db.execute({ sql: 'UPDATE clients SET consent_at=COALESCE(consent_at,?),consent_v=COALESCE(consent_v,?) WHERE id=?', args: [ts(), POL_V, cid] }); // constancia de la autorización
      mirror(q.b, 'Citas', [ts(), b.date + ' ' + b.time, x.name, name, p, what]); notify(q, q.b, x.id, apMsg('new', { starts_at: start, client: name, notes: what, barber: x.name })); invite(q, Number(i.lastInsertRowid), 'new');
      return r.json({ ok: 1, barber: x.name, dur: d, token });
    }
  }
  r.status(409).json({ error: 'Esa hora acaba de ser tomada. Elige otra.' });
}));
const apptBy = t => one('SELECT a.id,a.business_id,a.barber_id,a.starts_at,a.dur,a.notes,a.status,u.name barber,c.name client,c.phone FROM appointments a JOIN users u ON u.id=a.barber_id LEFT JOIN clients c ON c.id=a.client_id WHERE a.token=?', [String(t || '')]);
app.get('/api/public/appt', A(async (q, r) => {
  const a = await apptBy(q.query.t); if (!a) return r.status(404).json({ error: 'No encontramos esta cita' });
  const [g, z] = await Promise.all([cfgGet(a.business_id), one('SELECT slug,name FROM businesses WHERE id=?', [a.business_id])]);
  r.json({ slug: z?.slug, bizName: z?.name, barber: a.barber, bid: a.barber_id, dur: a.dur || 30, date: a.starts_at.slice(0, 10), time: a.starts_at.slice(11, 16), what: (a.notes || '').replace('Web · ', ''), status: a.status, canChange: a.status == 'pendiente' && minsTo(a.starts_at) >= g.cancel_min, cancel_min: g.cancel_min, days: g.horizon_days });
}));
app.post('/api/public/cancel', A(async (q, r) => {
  const a = await apptBy(q.body.t); if (!a || a.status != 'pendiente') return r.status(404).json({ error: 'La cita ya no está activa' });
  const g = await cfgGet(q.b = a.business_id); // el negocio es el de la cita
  if (minsTo(a.starts_at) < g.cancel_min) return r.status(409).json({ error: 'Ya no se puede cancelar en línea. Escríbenos por WhatsApp.' });
  await db.execute({ sql: "UPDATE appointments SET status='cancelada' WHERE id=?", args: [a.id] });
  mirror(q.b, 'Citas', [ts(), a.starts_at.replace('T', ' '), a.barber, a.client || '', a.phone || '', 'CANCELADA · ' + (a.notes || '')]); notify(q, q.b, a.barber_id, apMsg('cancel', a)); invite(q, a.id, 'cancel'); r.json({ ok: 1 });
}));
app.post('/api/public/resched', A(async (q, r) => {
  const b = q.body, a = await apptBy(b.t); if (!a || a.status != 'pendiente') return r.status(404).json({ error: 'La cita ya no está activa' });
  const [g, c] = await Promise.all([cfgGet(q.b = a.business_id), catalog(a.business_id)]);
  if (minsTo(a.starts_at) < g.cancel_min) return r.status(409).json({ error: 'Ya no se puede cambiar en línea. Escríbenos por WhatsApp.' });
  if (!inRange(b.date, g) || !/^\d\d:\d\d$/.test(b.time || '')) return r.status(400).json({ error: 'Fecha u hora inválida' });
  const d = a.dur || 30, t = hm(b.time), x = c.barbers.find(z => z.id == a.barber_id);
  if (!x || !(await freeSlots(q.b, x, b.date, d, g, a.id)).includes(t)) return r.status(409).json({ error: 'Esa hora no está disponible. Elige otra.' });
  const i = await db.execute({ sql: `UPDATE appointments SET starts_at=:s WHERE id=:id AND NOT EXISTS(SELECT 1 FROM appointments o WHERE o.id!=:id AND o.barber_id=:b AND o.status='pendiente' AND datetime(o.starts_at)<datetime(:e) AND datetime(o.starts_at,'+'||COALESCE(o.dur,30)||' minutes')>datetime(:s))`,
    args: { s: b.date + 'T' + b.time, id: a.id, b: a.barber_id, e: b.date + 'T' + fm(t + d) } });
  if (!i.rowsAffected) return r.status(409).json({ error: 'Esa hora acaba de ser tomada. Elige otra.' });
  mirror(q.b, 'Citas', [ts(), b.date + ' ' + b.time, a.barber, a.client || '', a.phone || '', 'REAGENDADA (antes ' + a.starts_at.replace('T', ' ') + ')']);
  notify(q, q.b, a.barber_id, apMsg('moved', { ...a, starts_at: b.date + 'T' + b.time, from: a.starts_at })); invite(q, a.id, 'moved'); r.json({ ok: 1 });
}));
app.put('/api/lunch', auth, A(async (q, r) => { // el barbero fija su almuerzo; el admin el de cualquiera
  const id = isA(q) ? +q.body.barber_id : q.u.id, v = /^\d\d:\d\d$/.test(q.body.lunch || '') ? q.body.lunch : null; if (!id) return r.status(400).json({ error: 'Falta el barbero' });
  const i = await db.execute({ sql: "UPDATE memberships SET lunch=? WHERE user_id=? AND business_id=? AND role='staff'", args: [v, id, q.b] });
  if (!i.rowsAffected) return r.status(400).json({ error: 'Ese barbero no es de este negocio' });
  if (q.b == 1) await db.execute({ sql: "UPDATE users SET lunch=? WHERE id=? AND role='barbero'", args: [v, id] }); // compatibilidad con la versión anterior
  catReset(q.b); r.json({ ok: 1 });
}));
app.delete('/api/clients/:id', auth, adm, A(async (q, r) => { // derecho de supresión: borra los datos personales, conserva los números
  const c = await one('SELECT id FROM clients WHERE id=? AND business_id=?', [q.params.id, q.b]); if (!c) return NOT_HERE(r);
  await db.batch([{ sql: 'UPDATE cuts SET client_id=NULL WHERE client_id=? AND business_id=?', args: [c.id, q.b] }, { sql: "UPDATE appointments SET status='cancelada',client_id=NULL WHERE client_id=? AND business_id=?", args: [c.id, q.b] }, { sql: 'DELETE FROM clients WHERE id=? AND business_id=?', args: [c.id, q.b] }], 'write'); r.json({ ok: 1 });
}));

// ---- Agenda y disponibilidad ----
app.get('/api/appointments', auth, A(async (q, r) => r.json(await Q(
  `SELECT a.id,a.starts_at,a.notes,a.dur,a.token,a.status,u.name barber,c.name client,c.phone FROM appointments a JOIN users u ON u.id=a.barber_id LEFT JOIN clients c ON c.id=a.client_id
   WHERE a.business_id=? AND a.starts_at>=? AND a.status='pendiente' AND (?=1 OR a.barber_id=?) ORDER BY a.starts_at`, [q.b, q.query.from || '', isA(q), q.u.id]))));
app.post('/api/appointments', auth, A(async (q, r) => {
  const b = q.body, bar = isA(q) ? +b.barber_id : q.u.id, c = await catalog(q.b), s = c.services.find(x => x.id == b.service_id && x.kind == 'corte');
  if (!bar || !s || !/^\d{4}-\d\d-\d\d$/.test(b.date || '') || !/^\d\d:\d\d$/.test(b.time || '')) return r.status(400).json({ error: 'Elige barbero, servicio, día y hora' });
  if (!c.barbers.some(x => x.id == bar)) return r.status(400).json({ error: 'Ese barbero no es de este negocio' });
  const d = svcDur(c, s, +b.beard, +b.mask), st = b.date + 'T' + b.time, what = s.name + (b.beard ? ' + barba' : '') + (b.mask ? ' + mascarilla' : '');
  const i = await db.execute({ sql: `INSERT INTO appointments(business_id,barber_id,client_id,starts_at,dur,notes,token,svc,beard,mask) SELECT :z,:b,:c,:s,:d,:n,:k,:sv,:bd,:m WHERE NOT EXISTS(SELECT 1 FROM appointments a WHERE a.barber_id=:b AND a.status='pendiente' AND datetime(a.starts_at)<datetime(:e) AND datetime(a.starts_at,'+'||COALESCE(a.dur,30)||' minutes')>datetime(:s))`,
    args: { z: q.b, b: bar, c: await client(q.b, String(b.name || '').trim().slice(0, 60), b.phone), s: st, d, n: 'Equipo · ' + what, k: cr.randomBytes(12).toString('base64url'), sv: s.id, bd: b.beard ? 1 : 0, m: b.mask ? 1 : 0, e: b.date + 'T' + fm(hm(b.time) + d) } });
  if (!i.rowsAffected) return r.status(409).json({ error: 'Ese horario se cruza con otra cita del barbero' });
  notify(q, q.b, bar, apMsg('new', { starts_at: st, client: String(b.name || '').trim() || 'Sin nombre', notes: what, barber: c.barbers.find(x => x.id == bar)?.name || '' })); invite(q, Number(i.lastInsertRowid), 'new'); r.json({ ok: 1 });
}));
app.delete('/api/appointments/:id', auth, A(async (q, r) => {
  const a = await one("SELECT a.barber_id,a.starts_at,a.notes,u.name barber,c.name client FROM appointments a JOIN users u ON u.id=a.barber_id LEFT JOIN clients c ON c.id=a.client_id WHERE a.id=? AND a.business_id=? AND a.status='pendiente' AND (?=1 OR a.barber_id=?)", [q.params.id, q.b, isA(q), q.u.id]);
  await db.execute({ sql: "UPDATE appointments SET status='cancelada' WHERE id=? AND business_id=? AND (?=1 OR barber_id=?)", args: [q.params.id, q.b, isA(q), q.u.id] });
  if (a) { notify(q, q.b, a.barber_id, apMsg('cancel', a)); invite(q, +q.params.id, 'cancel'); } r.json({ ok: 1 });
}));
app.get('/api/availability', auth, A(async (q, r) => r.json(await Q('SELECT id,barber_id,weekday,start,"end" AS "end" FROM availability WHERE business_id=? AND (?=1 OR barber_id=?)', [q.b, isA(q), q.u.id]))));
app.put('/api/availability', auth, adm, A(async (q, r) => {
  const bid = +q.body.barber_id; if (!(await ownBarber(q.b, bid))) return r.status(400).json({ error: 'Ese barbero no es de este negocio' });
  const rows = Array.isArray(q.body.rows) ? q.body.rows : [];
  await db.batch([{ sql: 'DELETE FROM availability WHERE business_id=? AND barber_id=?', args: [q.b, bid] },
    ...rows.filter(x => /^\d\d:\d\d$/.test(x.start) && /^\d\d:\d\d$/.test(x.end) && x.start < x.end && +x.weekday >= 0 && +x.weekday <= 6).map(x => ({ sql: 'INSERT INTO availability(business_id,barber_id,weekday,start,"end") VALUES(?,?,?,?,?)', args: [q.b, bid, +x.weekday, x.start, x.end] }))], 'write');
  r.json({ ok: 1 });
}));

// ---- Usuarios (crear / actualizar / restablecer clave / desactivar) ----
// El usuario (nombre, usuario, clave, correo) es de la persona; el rol, el estado y el almuerzo son de su acceso a ESTE negocio.
app.post('/api/users', auth, adm, A(async (q, r) => {
  const b = q.body, un = String(b.username || '').trim().toLowerCase(), nm = String(b.name || '').trim(), role = b.role == 'admin' ? 'admin' : 'barbero';
  if (!un || !nm) return r.status(400).json({ error: 'Falta nombre o usuario' });
  if (!/^[a-z0-9._-]{3,30}$/.test(un)) return r.status(400).json({ error: 'El usuario debe tener de 3 a 30 letras o números, sin espacios ni tildes' });
  const id = +b.id || null, mem = id ? await one('SELECT role FROM memberships WHERE user_id=? AND business_id=?', [id, q.b]) : null;
  if (id && !mem) return NOT_HERE(r); // solo se edita a personas de este negocio
  const e = await one('SELECT id FROM users WHERE username=?', [un]);
  if (e && e.id != id) return r.status(409).json({ error: 'Ese usuario ya existe. Elige otro.' });
  if (id == q.u.id && (!b.active || role != 'admin')) return r.status(400).json({ error: 'No puedes desactivarte ni quitarte el rol de administrador' });
  if (mem?.role == 'owner' && id != q.u.id && (!b.active || role != 'admin' || !q.u.owner)) return r.status(403).json({ error: 'Solo el dueño puede cambiar su propio acceso' });
  const em = String(b.email || '').trim().toLowerCase() || null; if (em && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) return r.status(400).json({ error: 'Revisa el correo' });
  const pw = String(b.password || '');
  if (pw && id == q.u.id) return r.status(400).json({ error: 'Para cambiar tu propia clave usa "Cambiar mi clave" en tu cuenta' });
  if (pw && pw.length < 6) return r.status(400).json({ error: 'La clave temporal debe tener al menos 6 caracteres' });
  if (pw && id && await one('SELECT 1 x FROM memberships WHERE user_id=? AND business_id!=?', [id, q.b])) return r.status(403).json({ error: 'Esta persona también trabaja en otro negocio: debe cambiar la clave ella misma' });
  const mrole = mem?.role == 'owner' ? 'owner' : role == 'admin' ? 'admin' : 'staff', act = b.active ? 1 : 0;
  const temp = !id && !pw ? tempPass() : null; // sin clave escrita: se genera una aleatoria y se muestra una sola vez al administrador
  if (id) {
    // ¿Le queda acceso activo a otro negocio? Si no, el usuario entero queda activo o inactivo como su acceso aquí.
    const other = await one('SELECT 1 x FROM memberships WHERE user_id=? AND business_id!=? AND active=1', [id, q.b]), uact = other ? 1 : act;
    await db.batch([{ sql: 'UPDATE users SET name=?,username=?,email=?,active=?' + (other ? '' : ',role=?') + (pw ? ',pass=?,must_change=1' : '') + (pw || !act ? ',token_ver=COALESCE(token_ver,0)+1' : '') + ' WHERE id=?',
      args: [nm, un, em, uact, ...(other ? [] : [role]), ...(pw ? [hash(pw)] : []), id] },
      { sql: 'UPDATE memberships SET role=?,active=? WHERE user_id=? AND business_id=?', args: [mrole, act, id, q.b] }], 'write'); // nueva clave o desactivación: se cierran sus sesiones
  } else {
    const i = await db.execute({ sql: 'INSERT INTO users(name,username,pass,role,must_change,email) VALUES(?,?,?,?,1,?)', args: [nm, un, hash(pw || temp), role, em] });
    await db.execute({ sql: 'INSERT INTO memberships(user_id,business_id,role,active) VALUES(?,?,?,?)', args: [Number(i.lastInsertRowid), q.b, mrole, act] });
  }
  catReset(q.b); UC.clear(); r.json({ ok: 1, temp });
}));

// ---- Exportación CSV (sesión admin, o ?key=EXPORT_KEY para Google Sheets IMPORTDATA) ----
const EX = {
  cuts: `SELECT c.id,c.created_at fecha,u.name barbero,cl.name cliente,cl.phone telefono,s.name servicio,c.beard barba,c.mask mascarilla,c.price precio,c.pay pago FROM cuts c JOIN users u ON u.id=c.barber_id JOIN services s ON s.id=c.service_id LEFT JOIN clients cl ON cl.id=c.client_id WHERE c.business_id=:b ORDER BY c.id`,
  sales: `SELECT s.id,s.created_at fecha,u.name barbero,p.name producto,s.qty cantidad,s.unit_price precio,s.total,s.pay pago FROM sales s JOIN users u ON u.id=s.barber_id JOIN products p ON p.id=s.product_id WHERE s.business_id=:b ORDER BY s.id`,
  clients: `SELECT c.name nombre,c.phone telefono,c.cycle_days ciclo_dias,c.consent_at autorizacion,(SELECT COUNT(*) FROM cuts WHERE client_id=c.id) cortes,(SELECT MAX(created_at) FROM cuts WHERE client_id=c.id) ultimo_corte,date((SELECT MAX(created_at) FROM cuts WHERE client_id=c.id),'+'||c.cycle_days||' days') proximo_corte FROM clients c WHERE c.business_id=:b`,
  resumen: `SELECT substr(c.created_at,1,7) mes,u.name barbero,COUNT(*) cortes,SUM(c.price) ingresos_cortes,(SELECT COALESCE(SUM(total),0) FROM sales s WHERE s.business_id=:b AND s.barber_id=u.id AND substr(s.created_at,1,7)=substr(c.created_at,1,7)) ventas FROM cuts c JOIN users u ON u.id=c.barber_id WHERE c.business_id=:b GROUP BY mes,u.id`
};
const csv = rows => rows.length ? [Object.keys(rows[0]).join(','), ...rows.map(o => Object.values(o).map(v => '"' + String(v ?? '').replace(/"/g, '""') + '"').join(','))].join('\n') : '';
app.get('/api/export/:n', A(async (q, r) => {
  const byKey = KEY && q.query.key === KEY, u = byKey ? null : await me(q); if (!byKey && !(u?.role == 'admin' && !u.must_change)) return r.sendStatus(401);
  const sql = EX[q.params.n.replace('.csv', '')]; if (!sql) return r.sendStatus(404);
  r.type('text/csv; charset=utf-8').send('\ufeff' + csv(await Q(sql, { b: byKey ? 1 : u.b })));
}));

// ---- Verificación de la separación por negocio: cuántos registros tiene este negocio y que no haya filas sin negocio ----
app.get('/api/tenancy', auth, adm, A(async (q, r) => {
  const [biz, tables, mem, set, owner, nb] = await Promise.all([
    one('SELECT id,slug,name,type,status FROM businesses WHERE id=?', [q.b]),
    Promise.all(TENANT_TABLES.map(async t => ({ t, ...(await one(`SELECT SUM(business_id=?) rows,SUM(business_id IS NULL OR business_id NOT IN (SELECT id FROM businesses)) other FROM ${t}`, [q.b])) }))),
    one('SELECT COUNT(*) members,SUM(active) active FROM memberships WHERE business_id=?', [q.b]),
    one('SELECT COUNT(*) copied FROM business_settings WHERE business_id=?', [q.b]),
    one("SELECT u.name FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.business_id=? AND m.role='owner' AND m.active=1", [q.b]),
    one('SELECT COUNT(*) n FROM businesses')]);
  const t2 = tables.map(x => ({ t: x.t, rows: x.rows || 0, other: x.other || 0 }));
  r.json({ ok: !!biz && !!owner && t2.every(x => !x.other), phase: 2, businesses: nb.n, business: biz, owner: owner?.name || null, tables: t2, members: { members: mem.members, active: mem.active || 0 }, settings: { copied: set.copied } });
}));

// ---- Calendario y avisos ----------------------------------------------------------------------
// 1) ÁUREO → calendario del barbero: enlace .ics privado (iPhone y Google se suscriben con un toque).
// 2) Calendario personal → ÁUREO: el barbero pega el enlace iCal privado de su calendario; sus eventos con hora
//    bloquean las reservas. Solo se guarda "ocupado de tal a tal hora", nunca el título ni los detalles.
// 3) Avisos push: nueva cita, cambio o cancelación, directo al celular (gratis, sin servicios externos).
const ICAL = require('ical.js'), webpush = require('web-push');
const B5 = 5 * 36e5; // Colombia = UTC−5 todo el año
const origin = q => { const h = q.headers['x-forwarded-host'] || q.headers.host || ''; return (/^(localhost|127\.)/.test(h) ? 'http://' : 'https://') + h; };
const MES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'], DIA = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const fmtD = st => { const d = new Date(st.slice(0, 10) + 'T00:00:00Z'), [h, m] = st.slice(11, 16).split(':').map(Number);
  return `${DIA[d.getUTCDay()]} ${d.getUTCDate()} ${MES[d.getUTCMonth()]}, ${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };
const what = n => String(n || '').replace(/^(Web|Equipo) · /, '') || 'Cita';
const loc = ms => new Date(ms - B5).toISOString().slice(0, 16); // instante → 'YYYY-MM-DDTHH:MM' hora Colombia

// ----- 1) Enlace .ics -----
const icsEsc = t => String(t || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsFold = l => { const b = Buffer.from(l), out = []; let i = 0; // líneas de máx. 75 bytes sin partir caracteres
  while (i < b.length) { let j = Math.min(b.length, i + (i ? 74 : 75)); while (j < b.length && (b[j] & 0xc0) == 0x80) j--; out.push((i ? ' ' : '') + b.slice(i, j).toString()); i = j; }
  return out.join('\r\n'); };
const icsT = st => new Date(Date.parse(st.slice(0, 16) + ':00Z') + B5).toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
const calTok = async u => { const x = await one('SELECT cal_token FROM users WHERE id=?', [u.id]); if (x?.cal_token) return x.cal_token;
  const t = cr.randomBytes(18).toString('base64url'); await db.execute({ sql: 'UPDATE users SET cal_token=? WHERE id=?', args: [t, u.id] }); return t; };
app.get('/api/cal/:tok', A(async (q, r) => {
  const tok = String(q.params.tok).replace(/\.ics$/, ''), u = tok.length >= 20 && await one(`SELECT u.id,u.name,m.role,m.business_id b,z.name biz FROM users u JOIN memberships m ON m.user_id=u.id AND m.active=1
    JOIN businesses z ON z.id=m.business_id AND z.status IN ('activo','prueba') WHERE u.cal_token=? AND u.active=1 ORDER BY m.business_id LIMIT 1`, [tok]);
  if (!u) return r.status(404).type('text/plain').send('Calendario no encontrado');
  const all = u.role != 'staff', L = await Q(`SELECT a.id,a.starts_at,COALESCE(a.dur,30) dur,a.status,a.notes,u.name barber,c.name client,c.phone FROM appointments a JOIN users u ON u.id=a.barber_id LEFT JOIN clients c ON c.id=a.client_id
    WHERE a.business_id=? AND a.starts_at>=? AND a.status IN ('pendiente','atendida') AND (?=1 OR a.barber_id=?) ORDER BY a.starts_at LIMIT 2000`, [u.b, addD(today(), -30), all ? 1 : 0, u.id]);
  const now = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z', host = origin(q), first = u.name.split(' ')[0];
  const ln = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//AUREO//Agenda//ES', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:' + icsEsc(u.biz + (all ? '' : ' · ' + first)),
    'X-WR-TIMEZONE:America/Bogota', 'REFRESH-INTERVAL;VALUE=DURATION:PT15M', 'X-PUBLISHED-TTL:PT15M'];
  for (const a of L) {
    const end = new Date(Date.parse(a.starts_at.slice(0, 16) + ':00Z') + a.dur * 6e4).toISOString().slice(0, 16), done = a.status == 'atendida', w = what(a.notes);
    ln.push('BEGIN:VEVENT', 'UID:aureo-' + a.id + '@aureo', 'DTSTAMP:' + now, 'DTSTART:' + icsT(a.starts_at), 'DTEND:' + icsT(end),
      'SUMMARY:' + icsEsc((done ? '✓ ' : '✂ ') + (all ? a.barber.split(' ')[0] + ': ' : '') + (a.client || 'Cliente') + ' · ' + w),
      'DESCRIPTION:' + icsEsc([`Cliente: ${a.client || 'Sin nombre'}`, a.phone ? `Celular: +${a.phone}` : '', `Servicio: ${w} (${a.dur} min)`, all ? `Barbero: ${a.barber}` : '', /^Web/.test(a.notes || '') ? 'Reservada por la web' : 'Agendada por el equipo', `Panel: ${host}`].filter(Boolean).join('\n')),
      'LOCATION:' + icsEsc(u.biz), 'STATUS:CONFIRMED', 'TRANSP:OPAQUE');
    if (!done) ln.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'DESCRIPTION:' + icsEsc('En 15 min: ' + (a.client || 'cliente') + ' · ' + w), 'END:VALARM');
    ln.push('END:VEVENT');
  }
  ln.push('END:VCALENDAR');
  r.set({ 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'private, max-age=0', 'Content-Disposition': 'inline; filename="aureo.ics"' }).send(ln.map(icsFold).join('\r\n') + '\r\n');
}));

// ----- 2) Calendario personal → bloqueos -----
// Bogotá no tiene horario de verano: si un calendario no trae la definición de la zona, se usa esta.
try { const z = new ICAL.Component(ICAL.parse('BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nTZID:America/Bogota\r\nBEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nTZOFFSETFROM:-0500\r\nTZOFFSETTO:-0500\r\nTZNAME:COT\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\nEND:VCALENDAR')).getFirstSubcomponent('vtimezone'); ICAL.TimezoneService.register(new ICAL.Timezone(z)); } catch (e) {}
const extUrl = u => { u = String(u || '').trim().replace(/^webcals?:\/\//i, 'https://'); try { const x = new URL(u); return (x.protocol == 'https:' || (x.protocol == 'http:' && !process.env.VERCEL)) && !/\/api\/cal\//.test(x.pathname) ? x.href : null; /* http solo en pruebas locales */ } catch (e) { return null; } };
function parseBusy(text, from, to) { // → [[inicio ms, fin ms]] de los eventos con hora entre from y to
  const cal = new ICAL.Component(ICAL.parse(text)), out = [], byUid = {};
  for (const z of cal.getAllSubcomponents('vtimezone')) try { const tz = new ICAL.Timezone(z); if (!ICAL.TimezoneService.has(tz.tzid)) ICAL.TimezoneService.register(tz); } catch (e) {}
  const evs = cal.getAllSubcomponents('vevent').map(v => new ICAL.Event(v));
  for (const e of evs) if (!e.isRecurrenceException()) byUid[e.uid] = e;
  for (const e of evs) if (e.isRecurrenceException() && byUid[e.uid]) byUid[e.uid].relateException(e);
  const add = (c, s, en) => { // c = componente con estado/transparencia propios
    if (!s || s.isDate || String(c.getFirstPropertyValue('transp') || '').toUpperCase() == 'TRANSPARENT' || String(c.getFirstPropertyValue('status') || '').toUpperCase() == 'CANCELLED') return;
    const a = s.toUnixTime() * 1e3, b = (en ? en.toUnixTime() * 1e3 : a + 36e5); if (b > from && a < to && b > a) out.push([a, Math.min(b, a + 864e5)]);
  };
  for (const e of Object.values(byUid)) {
    if (!e.isRecurring()) { add(e.component, e.startDate, e.endDate); continue; }
    const it = e.iterator(); let t, n = 0;
    while ((t = it.next()) && n++ < 1500) { if (t.toUnixTime() * 1e3 > to) break; const d = e.getOccurrenceDetails(t); add(d.item.component, d.startDate, d.endDate); }
  }
  return out;
}
// Descarga segura del calendario: solo a direcciones públicas de internet (nunca a la red interna del servidor),
// máximo 3 redirecciones, 8 s y 5 MB. ALLOW_LOCAL_ICS=1 permite direcciones locales solo en pruebas fuera de Vercel.
const dns = require('dns').promises, net = require('net');
const privIp = ip => {
  if (net.isIPv6(ip)) { const v = ip.toLowerCase(), m = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/); if (m) return privIp(m[1]); if (/^::(ffff:)?[0-9a-f]/.test(v)) return true; // IPv4 escrita en hexadecimal
    return v == '::' || v == '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || /^ff/.test(v) || /^64:ff9b:/.test(v); }
  const [a, b] = ip.split('.').map(Number);
  return a == 0 || a == 10 || a == 127 || a >= 224 || (a == 100 && b >= 64 && b < 128) || (a == 169 && b == 254) || (a == 172 && b >= 16 && b < 32) || (a == 192 && b == 168) || (a == 198 && (b == 18 || b == 19));
};
const LOCAL_OK = !process.env.VERCEL && process.env.ALLOW_LOCAL_ICS == '1';
async function safeFetch(url, limit = 5e6) {
  const end = Date.now() + 8000;
  for (let hop = 0; hop <= 3; hop++) {
    const x = new URL(url); if (!extUrl(x.href)) throw oops('Ese enlace no está permitido');
    const host = x.hostname.replace(/^\[|\]$/g, ''), ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => { throw oops('No encontramos ese calendario: revisa el enlace'); })).map(a => a.address);
    if (!LOCAL_OK && (!ips.length || ips.some(privIp))) throw oops('Ese enlace no está permitido');
    const res = await fetch(x.href, { signal: AbortSignal.timeout(Math.max(1, end - Date.now())), headers: { Accept: 'text/calendar' }, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { res.body?.cancel().catch(() => {}); url = new URL(res.headers.get('location'), x).href; continue; }
    if (!res.ok) throw oops(res.status == 404 || res.status == 403 ? 'El enlace ya no funciona o no es público' : 'El calendario respondió ' + res.status);
    const rd = res.body.getReader(), parts = []; let n = 0;
    for (;;) { const { done, value } = await rd.read(); if (done) break; n += value.length; if (n > limit) { rd.cancel().catch(() => {}); throw oops('El calendario es demasiado grande'); } parts.push(value); }
    return Buffer.concat(parts).toString('utf8');
  }
  throw oops('El enlace redirige demasiadas veces');
}
const SYNC = {};
async function extSync(id, url) { // descarga el calendario y reemplaza los bloqueos guardados
  url = url || (await one('SELECT ext_url FROM users WHERE id=?', [id]))?.ext_url; if (!url) return 0;
  if (SYNC[id]) return SYNC[id];
  return SYNC[id] = (async () => {
    try {
      const hz = Math.max(14, ...(await Q("SELECT CAST(s.value AS INT) h FROM memberships m JOIN business_settings s ON s.business_id=m.business_id AND s.key='horizon_days' WHERE m.user_id=?", [id])).map(x => +x.h || 0));
      const from = Date.now() - 864e5, to = Date.now() + (Math.min(hz, 90) + 2) * 864e5;
      const txt = await safeFetch(url);
      if (!/BEGIN:VCALENDAR/.test(txt)) throw oops('Ese enlace no es un calendario (.ics)');
      const busy = parseBusy(txt, from, to);
      await db.batch([{ sql: 'DELETE FROM ext_busy WHERE barber_id=?', args: [id] }, ...busy.slice(0, 3000).map(([a, b]) => ({ sql: 'INSERT INTO ext_busy(barber_id,s,e) VALUES(?,?,?)', args: [id, loc(a), loc(b)] })),
        { sql: 'UPDATE users SET ext_at=?,ext_err=NULL WHERE id=?', args: [Date.now(), id] }], 'write');
      return busy.length;
    } catch (e) {
      const m = e.name == 'TimeoutError' ? 'El calendario tardó demasiado en responder' : e.pub ? e.message : /Invalid|parse|Expected/i.test(e.message) ? 'No pudimos leer ese calendario' : 'No pudimos descargar ese calendario';
      if (!e.pub) console.error('Calendario', id, e);
      await db.execute({ sql: 'UPDATE users SET ext_at=?,ext_err=? WHERE id=?', args: [Date.now(), m, id] }); throw oops(m);
    } finally { delete SYNC[id]; }
  })();
}
const EXT_TTL = 10 * 6e4; // se revisa como máximo cada 10 minutos
async function extBusy(id, date) { // bloqueos del día en minutos [[inicio, fin]]
  const [u, L] = await Promise.all([one('SELECT ext_url,ext_at FROM users WHERE id=?', [id]), Q('SELECT s,e FROM ext_busy WHERE barber_id=? AND s<? AND e>?', [id, date + 'T24:00', date + 'T00:00'])]);
  if (u?.ext_url && (!u.ext_at || Date.now() - u.ext_at > EXT_TTL)) {
    const job = extSync(id, u.ext_url).catch(e => console.error('Calendario', id, e.message));
    if (!u.ext_at) { await job; return extBusy(id, date); } // primera vez: se espera para no ofrecer horas ocupadas
    try { waitUntil(job); } catch (e) {}
  }
  return L.map(x => [x.s.slice(0, 10) < date ? 0 : hm(x.s.slice(11)), x.e.slice(0, 10) > date ? 1440 : hm(x.e.slice(11))]);
}

// ----- 3) Avisos push -----
let VAPID = null;
async function vapid() {
  if (VAPID) return VAPID;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) return VAPID = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  let c = Object.fromEntries((await Q("SELECT key,value FROM settings WHERE key IN ('vapid_pub','vapid_priv')")).map(x => [x.key, x.value]));
  if (!c.vapid_pub || !c.vapid_priv) { // primera vez: se generan las llaves y se guardan (gratis, sin configurar nada)
    const k = webpush.generateVAPIDKeys();
    await db.batch([{ sql: 'INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)', args: ['vapid_pub', k.publicKey] }, { sql: 'INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)', args: ['vapid_priv', k.privateKey] }], 'write');
    c = Object.fromEntries((await Q("SELECT key,value FROM settings WHERE key IN ('vapid_pub','vapid_priv')")).map(x => [x.key, x.value]));
  }
  return VAPID = { publicKey: c.vapid_pub, privateKey: c.vapid_priv };
}
// Remitente de los avisos (lo exige el estándar): el correo del negocio o la dirección de la página.
const subj = (q, g) => { const o = origin(q); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(g.biz_email || '') ? 'mailto:' + g.biz_email : o.startsWith('https://') ? o : 'https://localhost.invalid'; };
// Avisa al barbero de la cita y a los administradores (menos a quien hizo el cambio).
function notify(q, b, bid, msg) {
  const job = (async () => {
    const [k, g, subs] = await Promise.all([vapid(), cfgGet(b), Q("SELECT s.id,s.user_id,s.endpoint,s.p256dh,s.auth FROM push_subs s JOIN users u ON u.id=s.user_id JOIN memberships m ON m.user_id=u.id AND m.business_id=? AND m.active=1 WHERE u.active=1 AND (s.user_id=? OR m.role IN ('owner','admin')) AND s.user_id!=?", [b, bid, q.u?.id || 0])]);
    if (!subs.length) return;
    const subject = subj(q, g);
    await Promise.all(subs.map(s => webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify({ ...msg, url: msg.url || '/' }), { vapidDetails: { subject, ...k }, TTL: 6 * 3600, urgency: 'high' })
      .catch(e => (e.statusCode == 404 || e.statusCode == 410) ? db.execute({ sql: 'DELETE FROM push_subs WHERE id=?', args: [s.id] }) : console.error('Aviso:', e.statusCode || '', e.message))));
  })().catch(e => console.error('Avisos:', e.message));
  try { waitUntil(job); } catch (e) {}
  return job;
}
const apMsg = (kind, a) => { // a = {starts_at, client, notes, barber, from}
  const who = (a.client || 'Cliente') + ' · ' + what(a.notes) + (a.barber ? ' · con ' + a.barber.split(' ')[0] : ''), d = fmtD(a.starts_at);
  const m = kind == 'new' ? { title: 'Nueva cita · ' + d, body: who } : kind == 'cancel' ? { title: 'Cita cancelada · ' + d, body: who + ' · el espacio quedó libre' } : { title: 'Cita movida · ahora ' + d, body: who + ' · antes ' + fmtD(a.from) };
  return { ...m, tag: 'ap-' + kind + '-' + a.starts_at, url: '/#ag=' + a.starts_at.slice(0, 10) };
};

// ----- Pantalla "Calendario y avisos" -----
app.get('/api/sync', auth, A(async (q, r) => {
  const [tok, k, u, n, subs] = await Promise.all([calTok(q.u), vapid(), one('SELECT ext_url,ext_at,ext_err,email FROM users WHERE id=?', [q.u.id]), one('SELECT COUNT(*) n FROM ext_busy WHERE barber_id=? AND e>=?', [q.u.id, loc(Date.now())]), Q('SELECT endpoint FROM push_subs WHERE user_id=?', [q.u.id])]);
  r.json({ mail: { on: mailOn(), email: u?.email || '' }, cal: origin(q) + '/api/cal/' + tok + '.ics', key: k.publicKey, subs: subs.map(s => s.endpoint), ext: { on: !!u?.ext_url, host: u?.ext_url ? new URL(u.ext_url).hostname : '', at: u?.ext_at || null, err: u?.ext_err || '', n: n.n } });
}));
app.post('/api/sync/cal-reset', auth, A(async (q, r) => {
  await db.execute({ sql: 'UPDATE users SET cal_token=? WHERE id=?', args: [cr.randomBytes(18).toString('base64url'), q.u.id] }); r.json({ ok: 1 });
}));
app.put('/api/sync/ext', auth, A(async (q, r) => {
  if (q.u.role != 'barbero') return r.status(400).json({ error: 'Solo los barberos tienen agenda propia' });
  if (!q.body.url) { await db.batch([{ sql: 'UPDATE users SET ext_url=NULL,ext_at=NULL,ext_err=NULL WHERE id=?', args: [q.u.id] }, { sql: 'DELETE FROM ext_busy WHERE barber_id=?', args: [q.u.id] }], 'write'); return r.json({ ok: 1 }); }
  const url = extUrl(q.body.url); if (!url) return r.status(400).json({ error: 'Pega el enlace completo del calendario (empieza por https:// o webcal://)' });
  const n = await extSync(q.u.id, url).catch(e => { r.status(400).json({ error: e.message }); return null; }); if (n == null) return;
  await db.execute({ sql: 'UPDATE users SET ext_url=? WHERE id=?', args: [url, q.u.id] }); r.json({ ok: 1, n });
}));
app.post('/api/sync/ext-now', auth, A(async (q, r) => r.json({ ok: 1, n: await extSync(q.u.id) })));
app.post('/api/push/sub', auth, A(async (q, r) => {
  const s = q.body || {}; if (!/^https:\/\//.test(s.endpoint || '') || !s.keys?.p256dh || !s.keys?.auth) return r.status(400).json({ error: 'Suscripción inválida' });
  await db.execute({ sql: 'INSERT INTO push_subs(user_id,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,p256dh=excluded.p256dh,auth=excluded.auth', args: [q.u.id, s.endpoint, s.keys.p256dh, s.keys.auth, ts()] });
  r.json({ ok: 1 });
}));
app.post('/api/push/unsub', auth, A(async (q, r) => { await db.execute({ sql: 'DELETE FROM push_subs WHERE endpoint=? AND user_id=?', args: [String(q.body.endpoint || ''), q.u.id] }); r.json({ ok: 1 }); }));
app.post('/api/push/test', auth, A(async (q, r) => {
  const [k, subs] = await Promise.all([vapid(), Q('SELECT id,endpoint,p256dh,auth FROM push_subs WHERE user_id=?', [q.u.id])]); if (!subs.length) return r.status(400).json({ error: 'Activa los avisos primero' });
  const subject = subj(q, await cfgGet(q.b));
  const res = await Promise.allSettled(subs.map(s => webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify({ title: 'ÁUREO · Avisos activados', body: 'Así te llegarán las citas nuevas, cambios y cancelaciones.', url: '/' }), { vapidDetails: { subject, ...k }, TTL: 600 })));
  r.json({ ok: 1, sent: res.filter(x => x.status == 'fulfilled').length });
}));

// ----- 4) Invitación de calendario al correo del barbero -----
// Cada cita nueva, movida o cancelada llega como invitación (.ics) a su correo: Gmail/Google Calendar e iCloud
// la ponen sola en su calendario principal (con sus recordatorios) y el correo le avisa al instante.
// Se activa con GMAIL_USER + GMAIL_APP_PASSWORD (gratis) o con SMTP_URL; sin eso no se envía nada.
const nodemailer = require('nodemailer');
const MAIL_FROM = process.env.GMAIL_USER || process.env.MAIL_FROM || '';
let MT = null;
const mailer = () => MT || (MT = process.env.SMTP_URL ? nodemailer.createTransport(process.env.SMTP_URL)
  : process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD ? nodemailer.createTransport({ service: 'gmail', auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD.replace(/\s/g, '') } }) : null);
const mailOn = () => !!(MAIL_FROM && (process.env.SMTP_URL || process.env.GMAIL_APP_PASSWORD));
const okMail = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e || '');
function invite(q, apptId, kind) { // kind: new | moved | cancel
  if (!mailOn() || !apptId) return;
  const job = (async () => {
    const a = await one(`SELECT a.id,a.business_id,z.name biz,a.starts_at,COALESCE(a.dur,30) dur,a.notes,COALESCE(a.inv_seq,0) seq,u.name barber,u.email,c.name client,c.phone FROM appointments a JOIN businesses z ON z.id=a.business_id JOIN users u ON u.id=a.barber_id LEFT JOIN clients c ON c.id=a.client_id WHERE a.id=?`, [apptId]);
    if (!a || !okMail(a.email)) return;
    const seq = a.seq + (kind == 'new' ? 0 : 1), g = await cfgGet(a.business_id), host = origin(q), w = what(a.notes), cancel = kind == 'cancel';
    await db.execute({ sql: 'UPDATE appointments SET inv_seq=? WHERE id=?', args: [seq, a.id] });
    const end = new Date(Date.parse(a.starts_at.slice(0, 16) + ':00Z') + a.dur * 6e4).toISOString().slice(0, 16), now = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
    const desc = [`Cliente: ${a.client || 'Sin nombre'}`, a.phone ? `Celular: +${a.phone}` : '', `Servicio: ${w} (${a.dur} min)`, /^Web/.test(a.notes || '') ? 'Reservada por la web' : 'Agendada por el equipo', `Panel: ${host}`].filter(Boolean).join('\n');
    const ln = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//AUREO//Citas//ES', 'CALSCALE:GREGORIAN', 'METHOD:' + (cancel ? 'CANCEL' : 'REQUEST'), 'BEGIN:VEVENT',
      'UID:aureo-inv-' + a.id + '@aureo', 'SEQUENCE:' + seq, 'DTSTAMP:' + now, 'DTSTART:' + icsT(a.starts_at), 'DTEND:' + icsT(end),
      'SUMMARY:' + icsEsc('✂ ' + (a.client || 'Cliente') + ' · ' + w), 'DESCRIPTION:' + icsEsc(desc), 'LOCATION:' + icsEsc(a.biz + (g.biz_addr ? ' · ' + g.biz_addr : '')),
      'ORGANIZER;CN="' + String(a.biz).replace(/["\r\n]/g, '') + '":mailto:' + MAIL_FROM, 'ATTENDEE;CN="' + String(a.barber).replace(/["\r\n]/g, '') + '";ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=FALSE:mailto:' + a.email,
      'STATUS:' + (cancel ? 'CANCELLED' : 'CONFIRMED'), 'TRANSP:OPAQUE'];
    if (!cancel) ln.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'DESCRIPTION:' + icsEsc('En 15 min: ' + (a.client || 'cliente') + ' · ' + w), 'END:VALARM');
    ln.push('END:VEVENT', 'END:VCALENDAR');
    const ics = ln.map(icsFold).join('\r\n') + '\r\n', d = fmtD(a.starts_at);
    const subject = (kind == 'new' ? 'Nueva cita · ' : kind == 'moved' ? 'Cita movida · ahora ' : 'Cita cancelada · ') + d + ' · ' + (a.client || 'Cliente');
    const text = `${kind == 'new' ? 'Tienes una cita nueva' : kind == 'moved' ? 'Una cita cambió de hora' : 'Se canceló una cita; el espacio quedó libre'}.\n\n${d}\n${desc}\n\nYa quedó ${cancel ? 'quitada de' : 'en'} tu calendario.`;
    await mailer().sendMail({ from: { name: a.biz, address: MAIL_FROM }, to: { name: a.barber, address: a.email }, subject, text,
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#2b2e30"><p style="font-size:18px;margin:0 0 6px"><b>${subject}</b></p><p style="margin:0 0 14px;color:#5c6163">${text.split('\n')[0]}</p><p style="margin:0">${desc.split('\n').map(l => l.replace(/&/g, '&amp;').replace(/</g, '&lt;')).join('<br>')}</p></div>`,
      icalEvent: { method: cancel ? 'CANCEL' : 'REQUEST', filename: 'cita.ics', content: ics } });
  })().catch(e => console.error('Invitación:', e.message));
  try { waitUntil(job); } catch (e) {}
  return job;
}
app.put('/api/sync/email', auth, A(async (q, r) => {
  const e = String(q.body.email || '').trim().toLowerCase(); if (e && !okMail(e)) return r.status(400).json({ error: 'Revisa el correo' });
  await db.execute({ sql: 'UPDATE users SET email=? WHERE id=?', args: [e || null, q.u.id] }); UC.clear(); r.json({ ok: 1 });
}));
app.post('/api/sync/email-test', auth, A(async (q, r) => {
  if (!mailOn()) return r.status(400).json({ error: 'Falta configurar el correo que envía las invitaciones' });
  const u = await one('SELECT email,name FROM users WHERE id=?', [q.u.id]); if (!okMail(u?.email)) return r.status(400).json({ error: 'Primero guarda tu correo' });
  await mailer().sendMail({ from: { name: 'ÁUREO Barbería', address: MAIL_FROM }, to: u.email, subject: 'ÁUREO · Invitaciones activadas', text: `Hola ${u.name.split(' ')[0]}, desde ahora cada cita nueva, cambio o cancelación te llega a este correo y queda en tu calendario.` })
    .catch(e => { console.error('Correo de prueba', e); throw oops(e.responseCode == 535 || e.code == 'EAUTH' ? 'El correo que envía rechazó la clave de aplicación: revisa GMAIL_APP_PASSWORD en Vercel' : 'No se pudo enviar el correo de prueba (' + (e.code || e.responseCode || 'error') + ')'); });
  r.json({ ok: 1 });
}));

// ---- Página central de la plataforma (superadmin): lib/platform.js ----
require('../lib/platform')(app, { db, Q, one, A, oops, fail, hash, passOk, tempPass, sig, DUMMY, ipOf, strike, LIM, WIN, ts, today, NOW, NUM, STR, MIN, POL_V,
  relaxUniques, catReset, CFS, BIZ, UC, supportCookie, isReady });
if (!process.env.VERCEL) { // en Vercel lo hacen las reglas de vercel.json
  app.get('/plataforma', (q, r) => r.sendFile('plataforma.html', { root: 'public' }));
  app.get('/b/:slug', (q, r) => r.sendFile('index.html', { root: 'public' }));
}
module.exports = app;
if (require.main === module) app.listen(process.env.PORT || 3000, () => console.log('Barbería en http://localhost:' + (process.env.PORT || 3000)));
