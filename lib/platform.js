// Página central de la plataforma (superadmin). Vive en el mismo proyecto y la misma base que los negocios,
// pero con su propia cuenta y su propia sesión: el superadmin no es miembro de ningún negocio, y una cuenta
// de un negocio nunca entra aquí. Toda ruta /api/platform/* exige la sesión de superadmin (salvo el ingreso).
module.exports = (app, x) => {
  const { db, Q, one, A, oops, fail, hash, passOk, tempPass, sig, DUMMY, ipOf, strike, LIM, ts, today, NUM, STR, MIN, POL_V, relaxUniques, catReset, CFS, BIZ, UC, supportCookie, isReady } = x;

  // ---- Cuenta de superadmin: se crea una sola vez con SUPERADMIN_USER y SUPERADMIN_PASS (variables de Vercel).
  // Al entrar la primera vez obliga a cambiar la clave. Si ya existe un superadmin, las variables no hacen nada.
  const seed = async () => {
    const un = String(process.env.SUPERADMIN_USER || '').trim().toLowerCase(), pw = String(process.env.SUPERADMIN_PASS || '');
    if (!un || await one('SELECT 1 x FROM users WHERE is_superadmin=1')) return;
    if (!/^[a-z0-9._-]{3,30}$/.test(un) || pw.length < 8) return console.error('SUPERADMIN_USER debe tener 3 a 30 letras o números y SUPERADMIN_PASS al menos 8 caracteres');
    if (await one('SELECT 1 x FROM users WHERE username=?', [un])) return console.error(`SUPERADMIN_USER "${un}" ya lo usa una cuenta de un negocio: elige otro`);
    await db.execute({ sql: "INSERT INTO users(name,username,pass,role,must_change,is_superadmin,active) VALUES('Plataforma',?,?,'admin',1,1,1)", args: [un, hash(pw)] });
    await log(null, 'superadmin_creado', null, un);
  };
  let seeded = null;
  const ready = () => seeded || (seeded = isReady().then(seed).catch(e => { seeded = null; throw e; }));
  const log = (actor, action, b, detail) => db.execute({ sql: 'INSERT INTO audit_log(actor,action,business_id,detail) VALUES(?,?,?,?)', args: [actor, action, b, detail == null ? null : String(detail).slice(0, 500)] });

  // ---- Sesión propia: cookie "pt", solo para /api/platform, 12 horas, firmada distinto a la de los negocios
  const P = 'HttpOnly; Secure; SameSite=Strict; Path=/api/platform';
  const issue = (r, u) => { const b = u.id + '.' + (Date.now() + 12 * 36e5) + '.' + (+u.token_ver || 0); r.setHeader('Set-Cookie', `pt=${b}.${sig('plataforma.' + b)}; ${P}; Max-Age=43200`); };
  const who = async q => {
    const p = ((q.headers.cookie || '').split('; ').find(c => c.startsWith('pt='))?.slice(3) || '').split('.');
    if (p.length != 4 || !p.slice(0, 3).every(v => /^\d+$/.test(v)) || p[3] !== sig('plataforma.' + p.slice(0, 3).join('.')) || +p[1] < Date.now()) return;
    const u = await one('SELECT id,name,username,must_change,token_ver FROM users WHERE id=? AND is_superadmin=1 AND active=1', [p[0]]);
    return u && +u.token_ver == +p[2] ? u : undefined;
  };
  const FIRST = new Set(['/api/platform/me', '/api/platform/password']);
  const sa = (q, r, n) => ready().then(() => who(q)).then(u => {
    if (!(q.sa = u)) return r.status(401).json({ error: 'Inicia sesión en la plataforma' });
    if (u.must_change && !FIRST.has(q.path)) return r.status(403).json({ error: 'Primero cambia tu clave inicial', must_change: 1 });
    n();
  }, e => fail(q, r, e));

  app.post('/api/platform/login', A(async (q, r) => {
    await ready();
    const un = String(q.body.username || '').trim().toLowerCase().slice(0, 60), ku = 'pu:' + un, ki = 'pip:' + ipOf(q), now = Date.now();
    const lock = await one('SELECT MAX(until) t FROM login_attempts WHERE key IN (?,?)', [ku, ki]);
    if (lock?.t > now) return r.status(429).json({ error: `Demasiados intentos. Espera ${Math.ceil((lock.t - now) / 6e4)} minutos e intenta de nuevo.` });
    const u = await one('SELECT * FROM users WHERE username=? AND is_superadmin=1 AND active=1', [un]);
    if (!passOk(q.body.password, u?.pass || DUMMY)) { await db.batch([strike(ku, LIM.u, now), strike(ki, LIM.ip, now)], 'write'); return r.status(401).json({ error: 'Usuario o clave incorrectos' }); }
    await db.execute({ sql: 'DELETE FROM login_attempts WHERE key=?', args: [ku] });
    issue(r, u); await log(u.id, 'ingreso', null, ipOf(q)); r.json({ name: u.name, must_change: u.must_change });
  }));
  app.post('/api/platform/logout', (q, r) => { r.setHeader('Set-Cookie', `pt=; ${P}; Max-Age=0`); r.json({}); });
  app.get('/api/platform/me', sa, (q, r) => r.json({ name: q.sa.name, username: q.sa.username, must_change: q.sa.must_change }));
  app.put('/api/platform/password', sa, A(async (q, r) => {
    const u = await one('SELECT pass FROM users WHERE id=?', [q.sa.id]), cur = String(q.body.current || ''), nw = String(q.body.password || '');
    if (!passOk(cur, u.pass)) return r.status(400).json({ error: 'La clave actual no es correcta' });
    if (nw.length < 10 || nw == cur) return r.status(400).json({ error: 'La clave nueva debe tener al menos 10 caracteres y ser distinta de la actual' });
    await db.execute({ sql: 'UPDATE users SET pass=?,must_change=0,token_ver=COALESCE(token_ver,0)+1 WHERE id=?', args: [hash(nw), q.sa.id] });
    issue(r, await one('SELECT id,token_ver FROM users WHERE id=?', [q.sa.id])); await log(q.sa.id, 'cambio_clave', null); r.json({ ok: 1 });
  }));

  // ---- Negocios ----
  const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/, RESERVED = new Set(['api', 'b', 'plataforma', 'admin', 'www', 'app', 'static', 'public']);
  const STATUS = ['activo', 'prueba', 'suspendido'];
  app.get('/api/platform/businesses', sa, A(async (q, r) => {
    const m0 = today().slice(0, 7);
    r.json({ relaxed: !!(await one("SELECT 1 x FROM sqlite_master WHERE name='_old_clients'")), list: await Q(`SELECT z.id,z.slug,z.name,z.type,z.status,z.contact,z.notes,z.created_at,
      (SELECT u.name FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.business_id=z.id AND m.role='owner' LIMIT 1) owner,
      (SELECT u.username FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.business_id=z.id AND m.role='owner' LIMIT 1) owner_user,
      (SELECT COUNT(*) FROM memberships m WHERE m.business_id=z.id AND m.active=1 AND m.role='staff') staff,
      (SELECT COUNT(*) FROM appointments a WHERE a.business_id=z.id AND substr(a.starts_at,1,7)=:m) appts,
      (SELECT COUNT(*) FROM cuts c WHERE c.business_id=z.id AND substr(c.created_at,1,7)=:m) cuts,
      (SELECT COUNT(*) FROM clients c WHERE c.business_id=z.id) clients
      FROM businesses z ORDER BY z.id`, { m: m0 }) });
  }));

  // Crear un negocio a la medida: todo en UNA transacción (si algo falla, no queda nada a medias).
  // body: { name, slug, status, contact, notes, owner:{name,username,email}, settings:{...}, services:[{name,price,duration}],
  //         extras:{Barba:{price,duration,on}, Mascarilla:{...}}, products:[{name,price,cost}],
  //         staff:[{name,username,email,model,lunch,days:[0..6],start,end}], backup_ok }
  app.post('/api/platform/businesses', sa, A(async (q, r) => {
    const b = q.body || {}, name = String(b.name || '').trim().slice(0, 60), slug = String(b.slug || '').trim().toLowerCase(), status = b.status == 'activo' ? 'activo' : 'prueba';
    const bad = m => r.status(400).json({ error: m });
    if (name.length < 2) return bad('Escribe el nombre del negocio');
    if (!SLUG.test(slug) || RESERVED.has(slug)) return bad('El enlace debe tener de 3 a 40 letras minúsculas, números o guiones (sin espacios ni tildes)');
    if (await one('SELECT 1 x FROM businesses WHERE slug=?', [slug])) return bad('Ese enlace ya lo usa otro negocio');
    const hhmm = v => /^\d\d:\d\d$/.test(v || ''), money = v => Math.max(0, Math.round(+v || 0)), dur = v => Math.min(480, Math.max(5, Math.round(+v || 30)));
    const owner = b.owner || {}, people = [{ ...owner, role: 'owner' }, ...(Array.isArray(b.staff) ? b.staff : []).map(s => ({ ...s, role: 'staff' }))];
    for (const p of people) {
      p.name = String(p.name || '').trim().slice(0, 60); p.username = String(p.username || '').trim().toLowerCase(); p.email = String(p.email || '').trim().toLowerCase() || null;
      if (!p.name || !/^[a-z0-9._-]{3,30}$/.test(p.username)) return bad(`Revisa el nombre y el usuario de ${p.role == 'owner' ? 'el dueño' : p.name || 'un barbero'} (usuario: 3 a 30 letras o números, sin espacios ni tildes)`);
      if (p.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email)) return bad('Revisa el correo de ' + p.name);
    }
    const names = people.map(p => p.username); if (new Set(names).size != names.length) return bad('Hay dos personas con el mismo usuario');
    const taken = await Q(`SELECT username FROM users WHERE username IN (${names.map(() => '?').join(',')})`, names);
    if (taken.length) return bad('Estos usuarios ya existen, elige otros: ' + taken.map(t => t.username).join(', '));
    const services = (Array.isArray(b.services) ? b.services : []).filter(s => String(s.name || '').trim()).map(s => ({ name: String(s.name).trim().slice(0, 60), price: money(s.price), duration: dur(s.duration) }));
    if (!services.length) return bad('Agrega al menos un servicio');
    if (new Set(services.map(s => s.name.toLowerCase())).size != services.length) return bad('Hay servicios repetidos');
    const products = (Array.isArray(b.products) ? b.products : []).filter(p => String(p.name || '').trim()).map(p => ({ name: String(p.name).trim().slice(0, 60), price: money(p.price), cost: money(p.cost) }));
    const extras = ['Barba', 'Mascarilla'].map(n => ({ n, ...(b.extras?.[n] || {}) })).filter(e => e.on).map(e => ({ name: e.n, price: money(e.price), duration: dur(e.duration || (e.n == 'Barba' ? 15 : 10)) }));
    const staff = people.filter(p => p.role == 'staff');
    for (const s of staff) {
      s.days = [...new Set((Array.isArray(s.days) ? s.days : []).map(Number).filter(d => d >= 0 && d <= 6))]; s.start = hhmm(s.start) ? s.start : '09:00'; s.end = hhmm(s.end) ? s.end : '19:00';
      if (s.start >= s.end) return bad(`Revisa el horario de ${s.name}: la hora de inicio debe ser antes de la de salida`);
      s.model = s.model == 'split' ? 'split' : 'silla'; s.lunch = hhmm(s.lunch) ? s.lunch : null;
    }
    const set = b.settings || {}, settings = [...Object.keys(NUM).filter(k => set[k] != null && set[k] !== '').map(k => [k, Math.min(k.endsWith('_pct') ? 100 : 1e9, Math.max(MIN[k] || 0, +set[k] || NUM[k]))]),
      ...STR.filter(k => set[k] != null).map(k => [k, String(set[k]).trim().slice(0, 120)])];
    if (!settings.some(([k]) => k == 'biz_name')) settings.push(['biz_name', name]);
    // El primer negocio después de ÁUREO cambia los únicos globales (una sola vez): se exige haber descargado la copia antes.
    if (!(await one("SELECT 1 x FROM sqlite_master WHERE name='_old_clients'"))) {
      if (!b.backup_ok) return r.status(409).json({ error: 'Antes de crear el primer negocio descarga la copia de seguridad completa', need_backup: 1 });
      await relaxUniques(); await log(q.sa.id, 'unicos_por_negocio', null, 'clients, services, products, payouts → _old_*');
    }
    const temps = {}, st = [];
    st.push({ sql: 'INSERT INTO businesses(slug,name,type,status,contact,notes) VALUES(?,?,?,?,?,?)', args: [slug, name, 'barberia', status, String(b.contact || '').slice(0, 120) || null, String(b.notes || '').slice(0, 500) || null] });
    const BZ = '(SELECT id FROM businesses WHERE slug=?)', UID = '(SELECT id FROM users WHERE username=?)';
    for (const p of people) {
      temps[p.username] = tempPass();
      st.push({ sql: 'INSERT INTO users(name,username,pass,role,must_change,email) VALUES(?,?,?,?,1,?)', args: [p.name, p.username, hash(temps[p.username]), p.role == 'owner' ? 'admin' : 'barbero', p.email] },
        { sql: `INSERT INTO memberships(user_id,business_id,role,model,lunch,active) VALUES(${UID},${BZ},?,?,?,1)`, args: [p.username, slug, p.role, p.model || 'silla', p.lunch || null] });
      for (const d of p.days || []) st.push({ sql: `INSERT INTO availability(business_id,barber_id,weekday,start,"end") VALUES(${BZ},${UID},?,?,?)`, args: [slug, p.username, d, p.start, p.end] });
    }
    for (const s of services) st.push({ sql: `INSERT INTO services(business_id,name,kind,price,duration,active) VALUES(${BZ},?,'corte',?,?,1)`, args: [slug, s.name, s.price, s.duration] });
    for (const s of extras) st.push({ sql: `INSERT INTO services(business_id,name,kind,price,duration,active) VALUES(${BZ},?,'extra',?,?,1)`, args: [slug, s.name, s.price, s.duration] });
    for (const p of products) st.push({ sql: `INSERT INTO products(business_id,name,price,cost,active) VALUES(${BZ},?,?,?,1)`, args: [slug, p.name, p.price, p.cost] });
    for (const [k, v] of settings) st.push({ sql: `INSERT INTO business_settings(business_id,key,value) VALUES(${BZ},?,?)`, args: [slug, k, v] });
    await db.batch(st, 'write');
    const z = await one('SELECT id,slug,name,status FROM businesses WHERE slug=?', [slug]);
    await log(q.sa.id, 'negocio_creado', z.id, `${name} (${slug}) · ${staff.length} barberos · ${services.length} servicios`);
    r.json({ ok: 1, business: z, people: people.map(p => ({ name: p.name, username: p.username, role: p.role, temp: temps[p.username] })) });
  }));

  app.put('/api/platform/businesses/:id', sa, A(async (q, r) => {
    const z = await one('SELECT id,name,status FROM businesses WHERE id=?', [q.params.id]); if (!z) return r.status(404).json({ error: 'No encontrado' });
    const b = q.body || {}, status = STATUS.includes(b.status) ? b.status : z.status, name = String(b.name ?? z.name).trim().slice(0, 60) || z.name;
    await db.execute({ sql: 'UPDATE businesses SET status=?,name=?,contact=COALESCE(?,contact),notes=COALESCE(?,notes) WHERE id=?', args: [status, name, b.contact ?? null, b.notes ?? null, z.id] });
    BIZ.clear(); UC.clear(); // suspender cierra el acceso de su equipo y su página de reservas en segundos
    await log(q.sa.id, status != z.status ? 'estado_' + status : 'negocio_editado', z.id, name); r.json({ ok: 1 });
  }));

  // El dueño olvidó su clave: se genera una temporal y se cierran sus sesiones
  app.post('/api/platform/businesses/:id/owner-reset', sa, A(async (q, r) => {
    const o = await one("SELECT u.id,u.name,u.username FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.business_id=? AND m.role='owner' AND m.active=1", [q.params.id]);
    if (!o) return r.status(404).json({ error: 'Este negocio no tiene dueño activo' });
    if (await one('SELECT 1 x FROM memberships WHERE user_id=? AND business_id!=?', [o.id, q.params.id])) return r.status(409).json({ error: 'Esta persona tiene acceso a otro negocio: debe recuperar su clave con ese negocio' });
    const t = tempPass(); await db.execute({ sql: 'UPDATE users SET pass=?,must_change=1,token_ver=COALESCE(token_ver,0)+1 WHERE id=?', args: [hash(t), o.id] }); UC.delete(String(o.id));
    await log(q.sa.id, 'clave_dueno', +q.params.id, o.username); r.json({ ok: 1, name: o.name, username: o.username, temp: t });
  }));

  // Soporte: abre el panel del negocio tal como lo ve su dueño, solo lectura, por 2 horas
  app.post('/api/platform/businesses/:id/support', sa, A(async (q, r) => {
    const z = await one('SELECT id,slug,status FROM businesses WHERE id=?', [q.params.id]); if (!z) return r.status(404).json({ error: 'No encontrado' });
    if (z.status == 'suspendido') return r.status(409).json({ error: 'El negocio está suspendido: reactívalo para entrar' });
    const u = await one('SELECT id,token_ver FROM users WHERE id=?', [q.sa.id]);
    r.setHeader('Set-Cookie', [supportCookie(u, z.id), 's=1; Secure; SameSite=Strict; Path=/; Max-Age=7200']);
    await log(q.sa.id, 'soporte', z.id, 'solo lectura, 2 horas'); r.json({ ok: 1, url: z.slug == 'aureo' ? '/' : '/b/' + z.slug });
  }));

  app.get('/api/platform/audit', sa, A(async (q, r) => r.json(await Q('SELECT l.at,l.action,l.detail,z.name business,u.username actor FROM audit_log l LEFT JOIN businesses z ON z.id=l.business_id LEFT JOIN users u ON u.id=l.actor ORDER BY l.id DESC LIMIT 200'))));

  // ---- Copia de seguridad completa (todos los negocios): archivo .sql con la estructura y todos los datos ----
  // Se restaura en una base nueva con: turso db shell <base-nueva> < archivo.sql  (o sqlite3 nueva.db < archivo.sql)
  const sqlVal = v => v == null ? 'NULL' : typeof v == 'number' || typeof v == 'bigint' ? String(v) : v instanceof ArrayBuffer ? "X'" + Buffer.from(v).toString('hex') + "'" : "'" + String(v).replace(/'/g, "''") + "'";
  app.get('/api/platform/backup', sa, A(async (q, r) => {
    const objs = await Q("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_litestream%' AND name NOT LIKE 'libsql_%' ORDER BY type='index',name");
    const day = today(), out = [`-- Copia de seguridad de la plataforma · ${day} ${ts().slice(11)} (hora Colombia)`, '-- Contiene datos personales y claves cifradas de todos los negocios: guárdala en un lugar privado.', 'PRAGMA foreign_keys=OFF;', 'BEGIN TRANSACTION;'];
    const counts = {};
    for (const o of objs) {
      out.push(o.sql + ';');
      if (o.type != 'table' || o.name == 'login_attempts') continue;
      const rows = await db.execute(`SELECT * FROM "${o.name.replace(/"/g, '""')}"`), cols = rows.columns.map(c => '"' + c.replace(/"/g, '""') + '"').join(',');
      counts[o.name] = rows.rows.length;
      for (const x of rows.rows) out.push(`INSERT INTO "${o.name}"(${cols}) VALUES(${rows.columns.map((c, i) => sqlVal(x[i])).join(',')});`);
    }
    out.push('COMMIT;', '-- Filas por tabla: ' + JSON.stringify(counts));
    await log(q.sa.id, 'copia_descargada', null, Object.values(counts).reduce((a, b) => a + b, 0) + ' filas');
    const body = require('zlib').gzipSync(out.join('\n') + '\n'); // comprimido para el envío; el navegador guarda el .sql normal
    r.set({ 'Content-Type': 'application/sql; charset=utf-8', 'Content-Encoding': 'gzip', 'Content-Disposition': `attachment; filename="plataforma-respaldo-${day}.sql"`, 'X-Backup-Rows': JSON.stringify(counts) }).send(body);
  }));
};
