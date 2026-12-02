/* NANO BURGER backend — Node.js + PostgreSQL (Railway)
 * Env: DATABASE_URL, BOT_TOKEN, ADMIN_PASSWORD, WEBHOOK_SECRET, ADMIN_CHAT_ID, GROUP_CHAT_ID
 * Railway sets PORT and RAILWAY_PUBLIC_DOMAIN automatically. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { Pool, types } = require('pg');
const lib = require('./lib');
types.setTypeParser(20, Number);                       // BIGINT -> number
const env = process.env, CUR = env.CURRENCY || '$', PORT = env.PORT || 3000;
const pool = new Pool({ max: 10, idleTimeoutMillis: 30000, connectionTimeoutMillis: 8000, connectionString: env.DATABASE_URL, ssl: env.DATABASE_URL && !/localhost|\.internal/.test(env.DATABASE_URL) ? { rejectUnauthorized: false } : false });
const q = (s, p = []) => pool.query(s, p);
const ev = (oid, kind, actor = '', detail = '', c = pool) => c.query('INSERT INTO order_events(order_id,kind,actor,detail,at) VALUES($1,$2,$3,$4,$5)', [oid, kind, actor, String(detail).slice(0, 300), Date.now()]);
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

async function baseline(c) {
  await c.query(`CREATE TABLE IF NOT EXISTS products(id SERIAL PRIMARY KEY,name TEXT NOT NULL,category TEXT NOT NULL,price DOUBLE PRECISION NOT NULL,description TEXT DEFAULT '',tag TEXT DEFAULT '',image TEXT DEFAULT '',rating DOUBLE PRECISION,reviews INTEGER,offer INTEGER DEFAULT 0,large_add DOUBLE PRECISION DEFAULT 0,xl_add DOUBLE PRECISION DEFAULT 0,cheese_add DOUBLE PRECISION DEFAULT 0,patty_add DOUBLE PRECISION DEFAULT 0,bacon_add DOUBLE PRECISION DEFAULT 0,active INTEGER DEFAULT 1)`);
  await c.query(`CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY,name TEXT,phone TEXT,address TEXT,note TEXT,items TEXT,total DOUBLE PRECISION,status TEXT DEFAULT 'pending',created_at BIGINT,decided_at BIGINT)`);
  await c.query(`CREATE TABLE IF NOT EXISTS subscribers(chat_id BIGINT PRIMARY KEY,name TEXT,created_at BIGINT,blocked INTEGER DEFAULT 0)`);
  await c.query(`CREATE TABLE IF NOT EXISTS staff(id SERIAL PRIMARY KEY,role TEXT,login TEXT UNIQUE,salt TEXT,pass TEXT,name TEXT,phone TEXT,note TEXT,photo TEXT DEFAULT '',status TEXT DEFAULT 'pending',online INTEGER DEFAULT 0,lat DOUBLE PRECISION,lng DOUBLE PRECISION,loc_at BIGINT,created_at BIGINT)`);
  await c.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS courier_id INTEGER`);
  await c.query(`CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT)`);
  await c.query(`CREATE TABLE IF NOT EXISTS promos(code TEXT PRIMARY KEY,percent DOUBLE PRECISION NOT NULL,active INTEGER DEFAULT 1)`);
  await c.query(`CREATE TABLE IF NOT EXISTS reviews(id SERIAL PRIMARY KEY,order_id TEXT UNIQUE,name TEXT,rating INTEGER,text TEXT,created_at BIGINT)`);
  await c.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee DOUBLE PRECISION DEFAULT 0, ADD COLUMN IF NOT EXISTS discount DOUBLE PRECISION DEFAULT 0, ADD COLUMN IF NOT EXISTS promo TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS payment TEXT DEFAULT 'cash', ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS stage TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS stage_at BIGINT, ADD COLUMN IF NOT EXISTS eta TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS courier TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS courier_phone TEXT DEFAULT ''`);
}

const log = (level, msg, extra = {}) => console[level === 'error' ? 'error' : 'log'](JSON.stringify({ t: new Date().toISOString(), level, msg, ...extra }));
const MIGRATIONS = [
  { v: 1, name: 'baseline', run: baseline },
  { v: 2, name: 'tracking_idempotency_events', run: async c => {
    await c.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS track_token TEXT, ADD COLUMN IF NOT EXISTS idem_key TEXT, ADD COLUMN IF NOT EXISTS cancelled_at BIGINT, ADD COLUMN IF NOT EXISTS cancel_reason TEXT DEFAULT ''`);
    await c.query(`UPDATE orders SET track_token = replace(gen_random_uuid()::text,'-','') || replace(gen_random_uuid()::text,'-','') WHERE track_token IS NULL`);
    await c.query(`CREATE UNIQUE INDEX IF NOT EXISTS orders_track_token_uq ON orders(track_token)`);
    await c.query(`CREATE UNIQUE INDEX IF NOT EXISTS orders_idem_uq ON orders(idem_key) WHERE idem_key IS NOT NULL`);
    await c.query(`CREATE TABLE IF NOT EXISTS order_events(id BIGSERIAL PRIMARY KEY,order_id TEXT NOT NULL,kind TEXT NOT NULL,actor TEXT DEFAULT '',detail TEXT DEFAULT '',at BIGINT NOT NULL)`);
    await c.query(`CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events(order_id,at)`);
    await c.query(`CREATE INDEX IF NOT EXISTS orders_status_stage_idx ON orders(status,stage)`);
    await c.query(`CREATE INDEX IF NOT EXISTS orders_created_idx ON orders(created_at DESC)`);
  } },
];
async function migrate() {                               // versiyali migratsiya + advisory lock (ikki nusxa bir vaqtda ishlamasin)
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(727001)');
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at BIGINT)');
    const done = new Set((await c.query('SELECT version FROM schema_migrations')).rows.map(r => r.version));
    for (const m of MIGRATIONS) {
      if (done.has(m.v)) continue;
      await c.query('BEGIN');
      try { await m.run(c); await c.query('INSERT INTO schema_migrations(version,name,applied_at) VALUES($1,$2,$3)', [m.v, m.name, Date.now()]); await c.query('COMMIT'); log('info', 'migration applied', { v: m.v, name: m.name }); }
      catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    }
  } finally { await c.query('SELECT pg_advisory_unlock(727001)').catch(() => {}); c.release(); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
let ready = false, shuttingDown = false;

/* ---- auth ---- */
const hmac = m => crypto.createHmac('sha256', (env.ADMIN_PASSWORD || '') + '|nano').update(m).digest('hex');
const same = (a, b) => { const h = s => crypto.createHash('sha256').update(String(s)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
const makeToken = () => { const e = Date.now() + 12 * 3600e3; return e + '.' + hmac(String(e)); };
const isAdmin = req => { const [e, s] = (req.headers.authorization || '').replace('Bearer ', '').split('.'); return !!(e && s && +e > Date.now() && same(s, hmac(e))); };

/* ---- telegram ---- */
const tg = (method, body) => fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json()).catch(() => ({}));
function orderText(o) {
  const items = JSON.parse(o.items).map(i => `• ${esc(i.name)} × ${i.qty} = ${CUR}${(i.unit * i.qty).toFixed(2)}`).join('\n');
  return `<b>Order #${o.id}</b>\n${items}\n\n<b>Total: ${CUR}${(+o.total).toFixed(2)}</b>\n👤 ${esc(o.name)}\n📞 ${esc(o.phone)}\n📍 ${esc(o.address)}${o.lat ? `\n🗺 https://maps.google.com/?q=${o.lat},${o.lng}` : ''}\n💳 ${o.payment === 'card' ? 'Karta' : 'Naqd'}${+o.delivery_fee ? `\n🚚 ${CUR}${(+o.delivery_fee).toFixed(2)}` : ''}${+o.discount ? `\n🏷 -${CUR}${(+o.discount).toFixed(2)} (${esc(o.promo)})` : ''}${o.note ? `\n💬 ${esc(o.note)}` : ''}`;
}
async function decide(id, status) {
  const r = await q(`UPDATE orders SET status=$1,decided_at=$2,stage=CASE WHEN $1::text='approved' THEN 'confirmed' ELSE '' END,stage_at=$2 WHERE id=$3 AND status='pending'`, [status, Date.now(), id]);
  if (!r.rowCount) return false;                         // already decided -> never send twice
  await ev(id, 'status:' + status, 'admin');
  if (status === 'approved') {
    const o = (await q('SELECT * FROM orders WHERE id=$1', [id])).rows[0];
    const g = await tg('sendMessage', { chat_id: env.GROUP_CHAT_ID, text: '✅ ' + orderText(o), parse_mode: 'HTML' });
    if (!g.ok) {
      console.error('group send failed', JSON.stringify(g));
      await tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: `⚠️ #${id} guruhga yuborilmadi: ${g.description || 'noma‘lum xato'}\nGROUP_CHAT_ID: ${env.GROUP_CHAT_ID}` });
    }
  }
  return true;
}
const appUrl = () => env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN && 'https://' + env.RAILWAY_PUBLIC_DOMAIN) || '';
const openBtn = label => appUrl() ? { inline_keyboard: [[{ text: label || 'Ilovani ochish', web_app: { url: appUrl() } }]] } : undefined;
async function broadcast(b) {
  const subs = (await q('SELECT chat_id FROM subscribers WHERE blocked=0')).rows;
  const kb = openBtn(b.button), text = esc(b.text);
  let ok = 0, fail = 0;
  for (const s of subs) {
    const r = b.image ? await tg('sendPhoto', { chat_id: s.chat_id, photo: b.image, caption: text.slice(0, 1000), parse_mode: 'HTML', reply_markup: kb })
                      : await tg('sendMessage', { chat_id: s.chat_id, text: text.slice(0, 4000), parse_mode: 'HTML', reply_markup: kb });
    if (r.ok) ok++; else { fail++; if (r.error_code === 403) await q('UPDATE subscribers SET blocked=1 WHERE chat_id=$1', [s.chat_id]); }
    await new Promise(r => setTimeout(r, 50));            // Telegram limit ~30 msg/s
  }
  await tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: `📣 Xabar yuborildi: ${ok} ta yetib bordi, ${fail} ta bormadi.` });
}
const pw = (p, salt) => crypto.scryptSync(String(p), salt, 32).toString('hex');
const sTok = r => { const m = r.id + '.' + (Date.now() + 30 * 864e5); return m + '.' + hmac('staff|' + m); };
async function staffAuth(req, role) {
  const [id, e, sig] = (req.headers.authorization || '').replace('Bearer ', '').split('.');
  if (!id || !e || !sig || +e < Date.now() || !same(sig, hmac('staff|' + id + '.' + e))) return null;
  const r = (await q('SELECT * FROM staff WHERE id=$1', [+id])).rows[0];
  return r && r.status === 'active' && (!role || r.role === role) ? r : null;
}
const pub = r => ({ id: r.id, role: r.role, login: r.login, name: r.name, phone: r.phone, photo: r.photo, online: r.online, lat: r.lat, lng: r.lng, status: r.status });
const tries = new Map();
const tooMany = ip => { const t = tries.get(ip) || { n: 0, t: Date.now() }; if (Date.now() - t.t > 6e5) { t.n = 0; t.t = Date.now(); } t.n++; tries.set(ip, t); return t.n > 15; };
const WELCOME = 'Yumshoq bulochka, sershira kotlet va erigan pishloq. Bir tishlam, va to‘xtash qiyin.' + '\n\n' + 'Menyuni oching va sevimli burgeringizni tanlang.';
const WELCOME_PHOTO = 'https://images.unsplash.com/photo-1542574271-7f3b92e6c821?fm=jpg&q=80&w=1280&auto=format&fit=crop';  // Unsplash License (free to use)
const SET_KEYS = ['open', 'min_order', 'notice', 'name', 'address', 'phone', 'hours', 'lat', 'lng', 'fee', 'free_over', 'card', 'card_holder', 'tg'];
const getSet = async () => Object.fromEntries((await q('SELECT k,v FROM settings')).rows.map(r => [r.k, r.v]));
const SEED = [
  ['Burgerlar','Chicken Burger','burger1','Tovuq kotleti, tuzlangan bodring, pomidor va sous.'],
  ['Burgerlar','Cheese Chicken Burger','burger2','Tovuq kotleti, pishloq, salat bargi va pomidor.'],
  ['Burgerlar','Chicken Sub','sub','Tovuq kotleti, karam, pomidor va tuzlangan bodring.'],
  ['Pitsa','Pitsa Salami','pizza1','Salami, qo‘ziqorin, zaytun va bolgar qalampiri.'],
  ['Pitsa','Pitsa Mol go‘shtli','pizza2','Mol go‘shti, pomidor, zaytun va bolgar qalampiri.'],
  ['Tovuq','Tovuq strips','chicken',''],
  ['Snacklar','Fri (katta)','fries1',''],['Snacklar','Fri (kichik)','fries2',''],['Snacklar','Snack box','snack',''],
  ['Setlar','Katta set','set','Burgerlar, fri, pitsa va ichimlik.'],['Setlar','Burger kombo','combo','Burger, tovuq qanoti va ichimlik.'],
  ['Ichimliklar','Santal suvi 1L','water',''],
  ['Desertlar','Shokoladli desert','dessert1',''],['Desertlar','Kokosli desert','dessert2',''],['Desertlar','Gonkong vafli','waffle','Muzqaymoq va banan bilan.'],
];
async function seed() {                                  // narxlar 0: admin o'zi belgilaydi (narxsiz mahsulot sotilmaydi)
  let n = 0;
  for (const [c, name, img, d] of SEED) {
    const image = `/img/${img}.jpg`;
    if ((await q('SELECT 1 FROM products WHERE image=$1', [image])).rowCount) continue;
    await q('INSERT INTO products(name,category,price,description,image) VALUES($1,$2,0,$3,$4)', [name, c, d, image]); n++;
  }
  return n;
}
const unit = (p, i) => p.price + (i.size === 'Large' ? p.large_add : i.size === 'X Large' ? p.xl_add : 0) + (i.cheese ? p.cheese_add : 0) + (i.patty ? p.patty_add : 0) + (i.bacon ? p.bacon_add : 0);

/* ---- http ---- */
const readBody = req => new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > 2e5) { req.destroy(); no(new Error('big')); } }); req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(e); } }); });
const send = (res, d, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
const HTML = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')].find(f => fs.existsSync(f));

async function api(req, res, u) {
  const p = u.pathname, M = req.method;
  if (p === '/api/menu') {
    const rv = (await q('SELECT COALESCE(AVG(rating),0) avg, COUNT(*) n FROM reviews')).rows[0];
    return send(res, { products: (await q('SELECT * FROM products WHERE active=1 ORDER BY id')).rows, currency: CUR, settings: await getSet(), rev: { avg: Math.round(rv.avg * 10) / 10, count: rv.n } });
  }
  if (p === '/api/promo' && M === 'POST') {
    const b = await readBody(req), r = (await q('SELECT code,percent FROM promos WHERE code=$1 AND active=1', [String(b.code || '').trim().toUpperCase()])).rows[0];
    return r ? send(res, r) : send(res, { error: 'not found' }, 404);
  }
  if (p === '/api/reviews') return send(res, { list: (await q('SELECT name,rating,text,created_at FROM reviews ORDER BY id DESC LIMIT 30')).rows });
  if (p === '/api/review' && M === 'POST') {
    const b = await readBody(req), o = (await q(`SELECT id,name FROM orders WHERE track_token=$1 AND stage='delivered'`, [String(b.token || '')])).rows[0];
    if (!o) return send(res, { error: 'order' }, 400);
    const r = await q('INSERT INTO reviews(order_id,name,rating,text,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT (order_id) DO NOTHING', [o.id, o.name, Math.min(5, Math.max(1, Math.floor(+b.rating || 5))), String(b.text || '').slice(0, 300), Date.now()]);
    return send(res, { ok: !!r.rowCount }, r.rowCount ? 200 : 409);
  }
  if (p === '/api/order' && M === 'POST') {
    const b = await readBody(req);
    const name = String(b.name || '').trim().slice(0, 80), phone = String(b.phone || '').trim().slice(0, 30), address = String(b.address || '').trim().slice(0, 300);
    if (!name || phone.replace(/\D/g, '').length < 7 || !address || !Array.isArray(b.items) || !b.items.length || b.items.length > 40) return send(res, { error: 'invalid' }, 400);
    const map = Object.fromEntries((await q('SELECT * FROM products WHERE active=1')).rows.map(x => [x.id, x]));
    const items = []; let total = 0;
    for (const i of b.items) {
      const pr = map[i.pid], qty = Math.floor(+i.qty);
      if (!pr || !(pr.price > 0) || !(qty > 0 && qty <= 50)) return send(res, { error: 'invalid item' }, 400);
      const it = { pid: pr.id, name: pr.name, size: ['Regular', 'Large', 'X Large'].includes(i.size) ? i.size : 'Regular', cheese: !!i.cheese, patty: !!i.patty, bacon: !!i.bacon, qty };
      it.unit = unit(pr, it); total += it.unit * qty; items.push(it);
    }
    const set = await getSet(); let discount = 0, promo = '';
    if (set.open === '0') return send(res, { error: 'closed' }, 423);
    if (+set.min_order > 0 && total < +set.min_order) return send(res, { error: 'min_order' }, 400);
    if (b.promo) { const pr = (await q('SELECT code,percent FROM promos WHERE code=$1 AND active=1', [String(b.promo).trim().toUpperCase()])).rows[0]; if (pr) { discount = total * pr.percent / 100; promo = pr.code; } }
    const fee = (+set.free_over > 0 && total - discount >= +set.free_over) ? 0 : (+set.fee || 0);
    total = total - discount + fee;
    const lat = Number.isFinite(+b.lat) && b.lat !== '' && b.lat != null ? +b.lat : null, lng = lat != null && Number.isFinite(+b.lng) ? +b.lng : null;
    const o = { id: crypto.randomUUID().slice(0, 8).toUpperCase(), name, phone, address, note: String(b.note || '').slice(0, 300), items: JSON.stringify(items), total, delivery_fee: fee, discount, promo, payment: b.payment === 'card' ? 'card' : 'cash', lat, lng, created_at: Date.now() };
    const idem = String(req.headers['idempotency-key'] || '').trim().slice(0, 80) || null;
    const seen = idem && (await q('SELECT id,track_token,total FROM orders WHERE idem_key=$1', [idem])).rows[0];
    if (seen) return send(res, { id: seen.id, token: seen.track_token, total: seen.total, duplicate: true });
    const dup = (await q(`SELECT id,track_token,total FROM orders WHERE phone=$1 AND items=$2 AND total=$3 AND created_at>$4 AND status<>'cancelled' LIMIT 1`, [o.phone, o.items, o.total, Date.now() - 60e3])).rows[0];
    if (dup) return send(res, { id: dup.id, token: dup.track_token, total: dup.total, duplicate: true });
    const token = lib.newToken(), cx = await pool.connect();
    try {
      await cx.query('BEGIN');
      await cx.query('INSERT INTO orders(id,name,phone,address,note,items,total,created_at,delivery_fee,discount,promo,payment,lat,lng,track_token,idem_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)', [o.id, o.name, o.phone, o.address, o.note, o.items, o.total, o.created_at, o.delivery_fee, o.discount, o.promo, o.payment, o.lat, o.lng, token, idem]);
      await ev(o.id, 'created', 'customer', '', cx);
      await cx.query('COMMIT');
    } catch (e) {
      await cx.query('ROLLBACK').catch(() => {});
      if (e.code === '23505' && idem) { const x = (await q('SELECT id,track_token,total FROM orders WHERE idem_key=$1', [idem])).rows[0]; if (x) return send(res, { id: x.id, token: x.track_token, total: x.total, duplicate: true }); }
      throw e;
    } finally { cx.release(); }
    await tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: '🆕 ' + orderText(o), parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '✅ Tasdiqlash', callback_data: 'ok:' + o.id }, { text: '❌ Rad etish', callback_data: 'no:' + o.id }]] } });
    return send(res, { id: o.id, token, total });
  }
  if (p === '/api/order/cancel' && M === 'POST') {
    const b = await readBody(req);
    const r = await q(`UPDATE orders SET status='cancelled',cancelled_at=$1,cancel_reason=$2 WHERE track_token=$3 AND status='pending' RETURNING id`, [Date.now(), String(b.reason || 'mijoz bekor qildi').slice(0, 200), String(b.token || '')]);
    if (!r.rowCount) return send(res, { error: 'not cancellable' }, 409);            // tasdiqlangan buyurtmani mijoz o'zi bekor qila olmaydi
    await ev(r.rows[0].id, 'cancelled', 'customer', String(b.reason || ''));
    await tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: `Buyurtma #${r.rows[0].id} mijoz tomonidan bekor qilindi` });
    return send(res, { ok: true });
  }
  if (p === '/api/order' && M === 'GET') {
    const ids = (u.searchParams.get('t') || '').split(',').filter(x => x.length >= 20 && x.length <= 80).slice(0, 30);
    if (!ids.length) return send(res, []);
    return send(res, (await q(`SELECT o.id,o.status,o.stage,o.stage_at,o.eta,o.courier,o.courier_phone,o.total,o.delivery_fee,o.discount,o.created_at,o.items,o.lat,o.lng,s.lat clat,s.lng clng,s.photo cphoto FROM orders o LEFT JOIN staff s ON s.id=o.courier_id AND o.stage='delivering' WHERE o.track_token = ANY($1)`, [ids])).rows);
  }
  if (p.startsWith('/api/tg/')) {
    if (!env.WEBHOOK_SECRET || !same(p.slice(8), env.WEBHOOK_SECRET)) return send(res, {}, 403);
    const up = await readBody(req), m = up.message;
    if (m && m.chat && m.chat.type === 'private' && String(m.text || '').startsWith('/start')) {
      await q(`INSERT INTO subscribers(chat_id,name,created_at) VALUES($1,$2,$3) ON CONFLICT (chat_id) DO UPDATE SET blocked=0,name=$2`, [m.chat.id, String(m.from?.first_name || '').slice(0, 80), Date.now()]);
      const kb = openBtn('Zakaz qilish'), url = appUrl();
      const pics = [env.WELCOME_IMAGE, url && url + '/image.png', WELCOME_PHOTO, url && url + '/welcome.png'].filter(Boolean);   // your image -> Unsplash photo -> drawn banner -> text only
      let sent = false;
      for (const photo of pics) { const r = await tg('sendPhoto', { chat_id: m.chat.id, photo, caption: WELCOME, reply_markup: kb }); if (r.ok) { sent = true; break; } }
      if (!sent) await tg('sendMessage', { chat_id: m.chat.id, text: WELCOME, reply_markup: kb });
      return send(res, { ok: true });
    }
    const cb = up.callback_query;
    if (!cb) return send(res, { ok: true });
    if (String(cb.from.id) !== String(env.ADMIN_CHAT_ID)) { await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Ruxsat yo‘q' }); return send(res, { ok: true }); }
    const [act, id] = String(cb.data).split(':');
    if (act === 'sa' || act === 'sr') {
      await q('UPDATE staff SET status=$1 WHERE id=$2', [act === 'sa' ? 'active' : 'blocked', +id]);
      await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Saqlandi' });
      await tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [[{ text: act === 'sa' ? 'Tasdiqlandi' : 'Rad etildi', callback_data: 'x' }]] } });
      return send(res, { ok: true });
    }
    if (act !== 'ok' && act !== 'no') return send(res, { ok: true });
    const done = await decide(id, act === 'ok' ? 'approved' : 'rejected');
    await tg('answerCallbackQuery', { callback_query_id: cb.id, text: done ? 'Saqlandi' : 'Allaqachon hal qilingan' });
    if (done) await tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [[{ text: act === 'ok' ? '✅ Tasdiqlandi' : '❌ Rad etildi', callback_data: 'x' }]] } });
    return send(res, { ok: true });
  }
  if (p === '/api/staff/register' && M === 'POST') {
    const b = await readBody(req), role = b.role === 'cook' ? 'cook' : 'courier', login = String(b.login || '').trim().toLowerCase();
    const name = String(b.name || '').trim().slice(0, 60), phone = String(b.phone || '').trim().slice(0, 30), note = String(b.note || '').trim().slice(0, 300);
    if (!/^[a-z0-9_.]{3,30}$/.test(login) || String(b.password || '').length < 6 || !name || phone.replace(/\D/g, '').length < 7) return send(res, { error: 'invalid' }, 400);
    if ((await q('SELECT 1 FROM staff WHERE login=$1', [login])).rowCount) return send(res, { error: 'taken' }, 409);
    const salt = crypto.randomBytes(8).toString('hex');
    const r = await q(`INSERT INTO staff(role,login,salt,pass,name,phone,note,status,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,'pending',$8) RETURNING id`, [role, login, salt, pw(b.password, salt), name, phone, note, Date.now()]);
    await tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: `Yangi ${role === 'cook' ? 'oshpaz' : 'kuryer'} arizasi\n${esc(name)}\n${esc(phone)}${note ? '\n' + esc(note) : ''}`, parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: 'Tasdiqlash', callback_data: 'sa:' + r.rows[0].id }, { text: 'Rad etish', callback_data: 'sr:' + r.rows[0].id }]] } });
    return send(res, { ok: true });
  }
  if (p === '/api/staff/login' && M === 'POST') {
    if (tooMany(req.socket.remoteAddress)) return send(res, { error: 'many' }, 429);
    const b = await readBody(req), r = (await q('SELECT * FROM staff WHERE login=$1', [String(b.login || '').trim().toLowerCase()])).rows[0];
    if (!r || !same(pw(b.password || '', r.salt), r.pass)) return send(res, { error: 'wrong' }, 401);
    if (r.status !== 'active') return send(res, { error: r.status }, 403);
    return send(res, { token: sTok(r), me: pub(r) });
  }
  if (p.startsWith('/api/staff/') || p.startsWith('/api/courier/') || p.startsWith('/api/cook/')) {
    const me = await staffAuth(req, p.startsWith('/api/courier/') ? 'courier' : p.startsWith('/api/cook/') ? 'cook' : null);
    if (!me) return send(res, { error: 'unauthorized' }, 401);
    if (p === '/api/staff/me') return send(res, pub(me));
    if (p === '/api/staff/profile' && M === 'POST') {
      const b = await readBody(req);
      if (String(b.photo || '').length > 150000) return send(res, { error: 'image too big' }, 400);
      await q('UPDATE staff SET photo=COALESCE($1,photo),name=COALESCE(NULLIF($2,\'\'),name),phone=COALESCE(NULLIF($3,\'\'),phone) WHERE id=$4', [b.photo == null ? null : String(b.photo), String(b.name || '').slice(0, 60), String(b.phone || '').slice(0, 30), me.id]);
      return send(res, { ok: true });
    }
    if (p === '/api/staff/loc' && M === 'POST') {
      const b = await readBody(req);
      if (!Number.isFinite(+b.lat) || !Number.isFinite(+b.lng)) return send(res, { error: 'bad' }, 400);
      await q('UPDATE staff SET lat=$1,lng=$2,loc_at=$3 WHERE id=$4', [+b.lat, +b.lng, Date.now(), me.id]);
      return send(res, { ok: true });
    }
    if (p === '/api/staff/online' && M === 'POST') { const b = await readBody(req); await q('UPDATE staff SET online=$1,lat=CASE WHEN $1=1 THEN lat ELSE NULL END,lng=CASE WHEN $1=1 THEN lng ELSE NULL END WHERE id=$2', [b.online ? 1 : 0, me.id]); return send(res, { ok: true }); }
    if (p === '/api/courier/orders') {
      const rows = (await q(`SELECT id,name,phone,address,note,items,total,payment,lat,lng,stage,courier_id,stage_at,created_at FROM orders WHERE status='approved' AND ((stage IN ('confirmed','preparing','ready') AND courier_id IS NULL) OR (courier_id=$1 AND stage='delivering'))`, [me.id])).rows;
      const online = (await q(`SELECT COUNT(*) n FROM staff WHERE role='courier' AND status='active' AND online=1`)).rows[0].n, set = await getSet();
      return send(res, { me: pub(me), online, rest: { lat: set.lat, lng: set.lng, address: set.address }, coming: rows.filter(r => r.stage !== 'ready' && !r.courier_id).length,
        available: rows.filter(r => r.stage === 'ready' && !r.courier_id).map(({ name, phone, note, ...r }) => r), mine: rows.filter(r => r.courier_id === me.id) });
    }
    if (p === '/api/courier/claim' && M === 'POST') {
      if (!me.online) return send(res, { error: 'offline' }, 409);
      const b = await readBody(req);
      const r = await q(`UPDATE orders SET courier_id=$1,stage='delivering',stage_at=$2,courier=$3,courier_phone=$4 WHERE id=$5 AND status='approved' AND stage='ready' AND courier_id IS NULL`, [me.id, Date.now(), me.name, me.phone, String(b.id)]);
      if (r.rowCount) await ev(String(b.id), 'claimed', 'courier:' + me.id);
      return r.rowCount ? send(res, { ok: true }) : send(res, { error: 'taken' }, 409);   // birinchi bosgan kuryer oladi
    }
    if (p === '/api/courier/done' && M === 'POST') {
      const b = await readBody(req), r = await q(`UPDATE orders SET stage='delivered',stage_at=$1 WHERE id=$2 AND courier_id=$3 AND stage='delivering'`, [Date.now(), String(b.id), me.id]);
      if (r.rowCount) await ev(String(b.id), 'delivered', 'courier:' + me.id);
      return send(res, { ok: !!r.rowCount });
    }
    if (p === '/api/cook/orders') {
      const rows = (await q(`SELECT id,items,note,stage,stage_at,created_at FROM orders WHERE status='approved' AND courier_id IS NULL AND stage IN ('confirmed','preparing','ready') ORDER BY created_at`)).rows;
      return send(res, { me: pub(me), orders: rows });
    }
    if (p === '/api/cook/stage' && M === 'POST') {
      const b = await readBody(req);
      if (!['preparing', 'ready'].includes(b.stage)) return send(res, { error: 'bad' }, 400);
      const r = await q(`UPDATE orders SET stage=$1::text,stage_at=$2 WHERE id=$3 AND status='approved' AND ((stage='confirmed') OR (stage='preparing' AND $1::text='ready'))`, [b.stage, Date.now(), String(b.id)]);
      if (r.rowCount) await ev(String(b.id), 'stage:' + b.stage, 'cook:' + me.id);
      return send(res, { ok: !!r.rowCount });
    }
    return send(res, { error: 'not found' }, 404);
  }
  if (p === '/api/admin/login' && M === 'POST') {
    const { password } = await readBody(req);
    if (env.ADMIN_PASSWORD && same(String(password || ''), env.ADMIN_PASSWORD)) return send(res, { token: makeToken() });
    return send(res, { error: 'wrong password' }, 401);
  }
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(req)) return send(res, { error: 'unauthorized' }, 401);
    if (p === '/api/admin/orders') return send(res, (await q('SELECT * FROM orders ORDER BY created_at DESC LIMIT 200')).rows);
    if (p === '/api/admin/order/status') {
      const { id, status } = await readBody(req);
      if (!['approved', 'rejected'].includes(status)) return send(res, { error: 'bad status' }, 400);
      return send(res, { changed: await decide(id, status) });
    }
    if (p === '/api/admin/products' && M === 'GET') return send(res, (await q('SELECT * FROM products ORDER BY id')).rows);
    if (p === '/api/admin/product' && M === 'POST') {
      const b = await readBody(req), n = k => +b[k] || 0;
      if (!b.name || !b.category || !(+b.price >= 0)) return send(res, { error: 'invalid' }, 400);
      if (String(b.image || '').length > 150000) return send(res, { error: 'image too big' }, 400);
      const v = [String(b.name), String(b.category), +b.price, String(b.description || ''), String(b.tag || ''), String(b.image || ''), b.rating ? +b.rating : null, b.reviews ? Math.floor(+b.reviews) : null, b.offer ? 1 : 0, n('large_add'), n('xl_add'), n('cheese_add'), n('patty_add'), n('bacon_add'), b.active === 0 ? 0 : 1];
      if (b.id) await q('UPDATE products SET name=$1,category=$2,price=$3,description=$4,tag=$5,image=$6,rating=$7,reviews=$8,offer=$9,large_add=$10,xl_add=$11,cheese_add=$12,patty_add=$13,bacon_add=$14,active=$15 WHERE id=$16', [...v, +b.id]);
      else await q('INSERT INTO products(name,category,price,description,tag,image,rating,reviews,offer,large_add,xl_add,cheese_add,patty_add,bacon_add,active) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)', v);
      return send(res, { ok: true });
    }
    if (p === '/api/admin/product' && M === 'DELETE') { await q('DELETE FROM products WHERE id=$1', [+u.searchParams.get('id')]); return send(res, { ok: true }); }
    if (p === '/api/admin/subscribers') return send(res, (await q('SELECT COUNT(*) FILTER (WHERE blocked=0) active, COUNT(*) total FROM subscribers')).rows[0]);
    if (p === '/api/admin/broadcast' && M === 'POST') {
      const b = await readBody(req), text = String(b.text || '').trim();
      if (!text) return send(res, { error: 'empty' }, 400);
      const n = (await q('SELECT COUNT(*) n FROM subscribers WHERE blocked=0')).rows[0].n;
      broadcast({ text, image: String(b.image || '').trim(), button: String(b.button || '').trim().slice(0, 40) }).catch(e => console.error(e));
      return send(res, { queued: n });
    }
    if (p === '/api/admin/order/stage' && M === 'POST') {
      const b = await readBody(req);
      if (!['preparing', 'delivering', 'delivered'].includes(b.stage)) return send(res, { error: 'bad stage' }, 400);
      const r = await q(`UPDATE orders SET stage=$1,stage_at=$2,eta=COALESCE(NULLIF($3,''),eta),courier=COALESCE(NULLIF($4,''),courier),courier_phone=COALESCE(NULLIF($5,''),courier_phone) WHERE id=$6 AND status='approved'`, [b.stage, Date.now(), String(b.eta || '').slice(0, 20), String(b.courier || '').slice(0, 60), String(b.courier_phone || '').slice(0, 30), String(b.id)]);
      if (r.rowCount) await ev(String(b.id), 'stage:' + b.stage, 'admin');
      return send(res, { changed: r.rowCount });
    }
    if (p === '/api/admin/order/events') return send(res, (await q('SELECT kind,actor,detail,at FROM order_events WHERE order_id=$1 ORDER BY at', [u.searchParams.get('id') || ''])).rows);
    if (p === '/api/admin/settings' && M === 'GET') return send(res, await getSet());
    if (p === '/api/admin/settings' && M === 'POST') {
      const b = await readBody(req);
      for (const k of SET_KEYS) if (k in b) await q('INSERT INTO settings(k,v) VALUES($1,$2) ON CONFLICT (k) DO UPDATE SET v=$2', [k, String(b[k]).slice(0, 300)]);
      return send(res, { ok: true });
    }
    if (p === '/api/admin/promos' && M === 'GET') return send(res, (await q('SELECT * FROM promos ORDER BY code')).rows);
    if (p === '/api/admin/promo' && M === 'POST') {
      const b = await readBody(req), code = String(b.code || '').trim().toUpperCase().slice(0, 30), pc = +b.percent;
      if (!code || !(pc > 0 && pc <= 100)) return send(res, { error: 'invalid' }, 400);
      await q('INSERT INTO promos(code,percent,active) VALUES($1,$2,$3) ON CONFLICT (code) DO UPDATE SET percent=$2,active=$3', [code, pc, b.active === 0 ? 0 : 1]);
      return send(res, { ok: true });
    }
    if (p === '/api/admin/promo' && M === 'DELETE') { await q('DELETE FROM promos WHERE code=$1', [u.searchParams.get('code')]); return send(res, { ok: true }); }
    if (p === '/api/admin/staff' && M === 'GET') return send(res, (await q('SELECT id,role,login,name,phone,note,photo,status,online,lat,lng,loc_at,created_at FROM staff ORDER BY id DESC')).rows);
    if (p === '/api/admin/staff/status' && M === 'POST') {
      const b = await readBody(req);
      if (!['active', 'blocked', 'pending'].includes(b.status)) return send(res, { error: 'bad' }, 400);
      await q('UPDATE staff SET status=$1,online=CASE WHEN $1::text=\'active\' THEN online ELSE 0 END WHERE id=$2', [b.status, +b.id]);
      return send(res, { ok: true });
    }
    if (p === '/api/admin/staff' && M === 'DELETE') { await q('DELETE FROM staff WHERE id=$1', [+u.searchParams.get('id')]); return send(res, { ok: true }); }
    if (p === '/api/admin/seed' && M === 'POST') return send(res, { added: await seed() });
    if (p === '/api/admin/dashboard') {
      const off = (+env.TZ_OFFSET_H || 5) * 36e5, dk = t => Math.floor((t + off) / 864e5), today = dk(Date.now());
      const rows = (await q('SELECT items,total,status,created_at FROM orders WHERE created_at>=$1', [Date.now() - 31 * 864e5])).rows;
      const cat = Object.fromEntries((await q('SELECT id,category FROM products')).rows.map(x => [x.id, x.category]));
      const days = Array.from({ length: 7 }, (_, i) => ({ k: today - 6 + i, sum: 0 }));
      let tn = 0, mn = 0, ms = 0, ts = 0; const cats = {}, top = {};
      for (const r of rows) {
        const k = dk(r.created_at), ok = r.status === 'approved';
        if (k === today) { tn++; if (ok) ts += r.total; }
        if (!ok) continue;
        mn++; ms += r.total; const d = days.find(x => x.k === k); if (d) d.sum += r.total;
        for (const it of JSON.parse(r.items)) {
          const c = cat[it.pid] || 'Boshqa', v = it.unit * it.qty; cats[c] = (cats[c] || 0) + v;
          const t = top[it.name] || (top[it.name] = { qty: 0, sum: 0 }); t.qty += it.qty; t.sum += v;
        }
      }
      const pend = (await q(`SELECT COUNT(*) n FROM orders WHERE status='pending'`)).rows[0].n;
      const subs = (await q('SELECT COUNT(*) n FROM subscribers WHERE blocked=0')).rows[0].n;
      return send(res, { today: { n: tn, sum: ts }, month: { n: mn, sum: ms }, pending: pend, subs, days, cats: Object.entries(cats).map(([name, sum]) => ({ name, sum })).sort((a, b) => b.sum - a.sum), top: Object.entries(top).map(([name, v]) => ({ name, ...v })).sort((a, b) => b.qty - a.qty).slice(0, 5), currency: CUR });
    }
    if (p === '/api/admin/stats') {
      const day = new Date(); day.setUTCHours(0, 0, 0, 0);
      const s = (await q(`SELECT status,COUNT(*) n,COALESCE(SUM(total),0) sum FROM orders GROUP BY status`)).rows;
      const t = (await q(`SELECT COUNT(*) n,COALESCE(SUM(total),0) sum FROM orders WHERE status='approved' AND created_at>=$1`, [day.getTime()])).rows[0];
      return send(res, { byStatus: s, today: t, currency: CUR });
    }
  }
  return send(res, { error: 'not found' }, 404);
}

const ipOf = req => (String(req.headers['x-forwarded-for'] || '').split(',').pop() || req.socket.remoteAddress || '').trim();
const apiLimit = lib.makeLimiter(240, 60e3), orderLimit = lib.makeLimiter(8, 10 * 60e3), adminLimit = lib.makeLimiter(10, 10 * 60e3);
const server = http.createServer(async (req, res) => {
  const t0 = Date.now(), u = new URL(req.url, 'http://x');
  for (const [k, v] of Object.entries(lib.SEC_HEADERS)) res.setHeader(k, v);
  res.on('finish', () => { if (u.pathname.startsWith('/api/')) log('info', 'req', { m: req.method, p: u.pathname.startsWith('/api/tg/') ? '/api/tg/*' : u.pathname, s: res.statusCode, ms: Date.now() - t0 }); });
  try {
    if (u.pathname === '/healthz') return send(res, { ok: true });
    if (u.pathname === '/readyz') { if (!ready || shuttingDown) return send(res, { ok: false }, 503); try { await q('SELECT 1'); return send(res, { ok: true }); } catch { return send(res, { ok: false }, 503); } }
    if (u.pathname.startsWith('/api/')) {
      const ip = ipOf(req);
      if (apiLimit(ip)) return send(res, { error: 'rate limit' }, 429);
      if (!ready) return send(res, { error: 'starting' }, 503);
      if (req.method === 'POST' && u.pathname === '/api/order' && orderLimit(ip)) return send(res, { error: 'rate limit' }, 429);
      if (u.pathname === '/api/admin/login' && adminLimit(ip)) return send(res, { error: 'rate limit' }, 429);
      return await api(req, res, u);
    }
    if (u.pathname.startsWith('/img/')) {
      const n = path.basename(u.pathname), f = [path.join(__dirname, 'public', 'img', n), path.join(__dirname, 'public', n)].find(x => fs.existsSync(x)) || '', ct = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }[path.extname(n)];
      if (!ct || !f) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': ct, 'cache-control': 'public, max-age=86400' });
      return fs.createReadStream(f).on('error', () => res.end()).pipe(res);
    }
    if (u.pathname === '/welcome.png' || u.pathname === '/image.png') {
      const n = u.pathname.slice(1), f = [path.join(__dirname, 'public', n), path.join(__dirname, n)].find(x => fs.existsSync(x));
      if (!f) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600' });
      return fs.createReadStream(f).on('error', () => res.end()).pipe(res);
    }
    if (['/staff', '/courier', '/kitchen'].includes(u.pathname)) {
      const f = path.join(__dirname, 'public', 'staff.html');
      if (!fs.existsSync(f)) { res.writeHead(404); return res.end('staff.html topilmadi'); }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return fs.createReadStream(f).on('error', () => res.end()).pipe(res);
    }
    if (!HTML) { res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('index.html topilmadi: repo ichida public/index.html bo\'lishi kerak'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    fs.createReadStream(HTML).on('error', () => res.end()).pipe(res);
  } catch (e) { log('error', 'unhandled', { err: e.message, p: u.pathname }); if (!res.headersSent) send(res, { error: 'server error' }, 500); }
});
async function boot() {
  for (;;) {                                             // DB/migratsiya bo'lmasa /readyz 503 qaytaradi, sog'lom deb ko'rsatmaydi
    try { await migrate(); if (!(await q('SELECT COUNT(*) n FROM products')).rows[0].n) await seed(); ready = true; log('info', 'ready'); break; }
    catch (e) { ready = false; log('error', 'startup failed', { err: e.message }); if (shuttingDown) return; await sleep(10000); }
  }
  const dom = env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN && 'https://' + env.RAILWAY_PUBLIC_DOMAIN);
  if (env.BOT_TOKEN && env.WEBHOOK_SECRET && dom) log('info', 'setWebhook', { ok: !!(await tg('setWebhook', { url: `${dom}/api/tg/${env.WEBHOOK_SECRET}` })).ok });
}
function shutdown(sig) {
  if (shuttingDown) return; shuttingDown = true; log('info', 'shutdown', { sig });
  server.close(async () => { await pool.end().catch(() => {}); process.exit(0); });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM')); process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', e => log('error', 'unhandledRejection', { err: String(e) }));
if (process.argv.includes('--migrate')) migrate().then(() => { log('info', 'migrated'); return pool.end(); }).catch(e => { log('error', 'migrate failed', { err: e.message }); process.exit(1); });
else server.listen(PORT, () => { log('info', 'listening', { port: PORT }); boot(); });
