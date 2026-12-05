/* NANO BURGER backend — Node.js + PostgreSQL (Railway)
 * Env: DATABASE_URL, BOT_TOKEN, ADMIN_PASSWORD, WEBHOOK_SECRET, ADMIN_CHAT_ID, GROUP_CHAT_ID
 * Ixtiyoriy: VAPID_PUBLIC, VAPID_PRIVATE (Web Push), TZ_OFFSET_H
 * Railway sets PORT and RAILWAY_PUBLIC_DOMAIN automatically. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { Pool, types } = require('pg');
types.setTypeParser(20, Number);                       // BIGINT -> number
try { for (const l of require('fs').readFileSync(require('path').join(__dirname, '.env'), 'utf8').split(/\r?\n/)) { const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]; } } catch {}
const env = process.env, CUR = env.CURRENCY || '$', PORT = env.PORT || 3000;
const pool = new Pool({ connectionString: env.DATABASE_URL, ssl: env.DATABASE_URL && !/localhost|\.internal/.test(env.DATABASE_URL) ? { rejectUnauthorized: false } : false });
const q = (s, p = []) => pool.query(s, p);
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

async function init() {
  await q(`CREATE TABLE IF NOT EXISTS products(id SERIAL PRIMARY KEY,name TEXT NOT NULL,category TEXT NOT NULL,price DOUBLE PRECISION NOT NULL,description TEXT DEFAULT '',tag TEXT DEFAULT '',image TEXT DEFAULT '',rating DOUBLE PRECISION,reviews INTEGER,offer INTEGER DEFAULT 0,large_add DOUBLE PRECISION DEFAULT 0,xl_add DOUBLE PRECISION DEFAULT 0,cheese_add DOUBLE PRECISION DEFAULT 0,patty_add DOUBLE PRECISION DEFAULT 0,bacon_add DOUBLE PRECISION DEFAULT 0,active INTEGER DEFAULT 1)`);
  await q(`CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY,name TEXT,phone TEXT,address TEXT,note TEXT,items TEXT,total DOUBLE PRECISION,status TEXT DEFAULT 'pending',created_at BIGINT,decided_at BIGINT)`);
  await q(`CREATE TABLE IF NOT EXISTS subscribers(chat_id BIGINT PRIMARY KEY,name TEXT,created_at BIGINT,blocked INTEGER DEFAULT 0)`);
  await q(`CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT)`);
  await q(`CREATE TABLE IF NOT EXISTS promos(code TEXT PRIMARY KEY,percent DOUBLE PRECISION NOT NULL,active INTEGER DEFAULT 1)`);
  await q(`CREATE TABLE IF NOT EXISTS reviews(id SERIAL PRIMARY KEY,order_id TEXT UNIQUE,name TEXT,rating INTEGER,text TEXT,created_at BIGINT)`);
  await q(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee DOUBLE PRECISION DEFAULT 0, ADD COLUMN IF NOT EXISTS discount DOUBLE PRECISION DEFAULT 0, ADD COLUMN IF NOT EXISTS promo TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS payment TEXT DEFAULT 'cash', ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS stage TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS stage_at BIGINT, ADD COLUMN IF NOT EXISTS eta TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS courier TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS courier_phone TEXT DEFAULT ''`);
  await q(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS courier_lat DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS courier_lng DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS courier_at BIGINT, ADD COLUMN IF NOT EXISTS courier_arrived BIGINT`);
  await q(`CREATE TABLE IF NOT EXISTS staff(id SERIAL PRIMARY KEY,role TEXT NOT NULL,name TEXT,phone TEXT,login TEXT UNIQUE NOT NULL,pass_hash TEXT,pass_salt TEXT,status TEXT DEFAULT 'pending',online INTEGER DEFAULT 0,created_at BIGINT,last_seen BIGINT DEFAULT 0,push_subscription TEXT,earnings_total DOUBLE PRECISION DEFAULT 0,lat DOUBLE PRECISION,lng DOUBLE PRECISION,loc_at BIGINT,tg_chat BIGINT)`);
  await q(`CREATE TABLE IF NOT EXISTS offers(id SERIAL PRIMARY KEY,order_id TEXT,role TEXT,staff_id INTEGER,status TEXT,seq INTEGER DEFAULT 0,round INTEGER DEFAULT 1,expires_at BIGINT DEFAULT 0,created_at BIGINT)`);
  await q(`CREATE INDEX IF NOT EXISTS offers_o ON offers(order_id,role,status)`);
  await q(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS cook_id INTEGER, ADD COLUMN IF NOT EXISTS courier_id INTEGER, ADD COLUMN IF NOT EXISTS ready_at BIGINT, ADD COLUMN IF NOT EXISTS offered_count INTEGER DEFAULT 0, ADD COLUMN IF NOT EXISTS reoffer_at BIGINT DEFAULT 0, ADD COLUMN IF NOT EXISTS courier_fee DOUBLE PRECISION DEFAULT 0, ADD COLUMN IF NOT EXISTS cstep TEXT DEFAULT ''`);
  if (!(await q('SELECT COUNT(*) n FROM products')).rows[0].n) await seed();
}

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
  if (status === 'approved') {
    const o = (await q('SELECT * FROM orders WHERE id=$1', [id])).rows[0];
    const g = await tg('sendMessage', { chat_id: env.GROUP_CHAT_ID, text: '✅ ' + orderText(o), parse_mode: 'HTML', reply_markup: stageKb(id, 'confirmed') });
    if (!g.ok) {
      console.error('group send failed', JSON.stringify(g));
      await tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: `⚠️ #${id} guruhga yuborilmadi: ${g.description || 'noma‘lum xato'}\nGROUP_CHAT_ID: ${env.GROUP_CHAT_ID}` });
    }
    announce(id, 'cook').catch(console.error);
  }
  return true;
}

/* ---- courier token / links / stages ---- */
const ctok = id => hmac('c|' + id).slice(0, 20);
const appUrl = () => env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN && 'https://' + env.RAILWAY_PUBLIC_DOMAIN) || '';
const courierLink = id => appUrl() ? `${appUrl()}/#courier/${id}.${ctok(id)}` : '';
const STG = [['preparing', '👨‍🍳 Tayyorlanmoqda'], ['delivering', '🛵 Yo‘lda'], ['arrived', '📍 Yetib keldi'], ['delivered', '✅ Yetkazildi']];
const RANK = { confirmed: 0, preparing: 1, delivering: 2, arrived: 3, delivered: 4 };
function stageKb(id, stage) {
  const r = RANK[stage] ?? 0, row = STG.map(([s, l]) => ({ text: (RANK[s] <= r ? '✔ ' : '') + l, callback_data: `st:${id}:${s}` }));
  const kb = [row.slice(0, 2), row.slice(2)], url = courierLink(id);
  if (/^https:\/\//.test(url)) kb.push([{ text: '🛵 Kuryer: men yetkazaman', url }]);
  return { inline_keyboard: kb };
}
async function setStage(id, stage, x = {}) {
  const r = await q(`UPDATE orders SET stage=$1,stage_at=$2,eta=COALESCE(NULLIF($3,''),eta),courier=COALESCE(NULLIF($4,''),courier),courier_phone=COALESCE(NULLIF($5,''),courier_phone) WHERE id=$6 AND status='approved'`,
    [stage, Date.now(), String(x.eta || '').slice(0, 20), String(x.courier || '').slice(0, 60), String(x.courier_phone || '').slice(0, 30), String(id)]);
  return r.rowCount;
}

/* ---- voice call signaling (WebRTC): in-memory queues, long-poll ---- */
const CQ = new Map(), OKC = new Map();
const cent = (o, role) => { const k = o + ':' + role; let e = CQ.get(k); if (!e) CQ.set(k, e = { msgs: [], wait: null, ts: Date.now() }); return e; };
function cpush(o, role, m) {
  const e = cent(o, role); e.ts = Date.now();
  if (m.type === 'ring') e.msgs = [];
  e.msgs.push({ ...m, at: Date.now() }); if (e.msgs.length > 100) e.msgs.shift();
  if (e.wait) e.wait();
}
function cpoll(o, role, res, ms = 20000) {
  const e = cent(o, role); e.ts = Date.now();
  const take = () => { const now = Date.now(), m = e.msgs.filter(x => now - x.at < 60000); e.msgs = []; return m; };
  return new Promise(ok => {
    if (e.msgs.length) return ok(take());
    if (e.wait) e.wait();                                  // release previous poller
    let t;
    const fin = () => { clearTimeout(t); if (e.wait === fin) e.wait = null; ok(take()); };
    e.wait = fin; t = setTimeout(fin, ms);
    res.on('close', () => { if (e.wait === fin) { e.wait = null; clearTimeout(t); ok([]); } });
  });
}
async function okRole(o, me, t) {
  o = String(o || ''); if (!/^[0-9A-F]{8}$/.test(o)) return false;
  if (me === 'k') return same(String(t || ''), ctok(o));
  if (me === 'c') {
    const c = OKC.get(o); if (c && Date.now() - c < 6e4) return true;
    if ((await q(`SELECT 1 FROM orders WHERE id=$1 AND status='approved'`, [o])).rowCount) { OKC.set(o, Date.now()); return true; }
  }
  return false;
}
setInterval(() => { const n = Date.now(); for (const [k, e] of CQ) if (!e.wait && n - e.ts > 6e5) CQ.delete(k); for (const [k, v] of OKC) if (n - v > 3e5) OKC.delete(k); }, 6e4).unref();
const num = v => (v === '' || v == null) ? NaN : +v;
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
const WELCOME = 'Yumshoq bulochka, sershira kotlet va erigan pishloq. Bir tishlam, va to‘xtash qiyin.' + '\n\n' + 'Menyuni oching va sevimli burgeringizni tanlang.';
const WELCOME_PHOTO = 'https://images.unsplash.com/photo-1542574271-7f3b92e6c821?fm=jpg&q=80&w=1280&auto=format&fit=crop';  // Unsplash License (free to use)
const SET_KEYS = ['courier_fee', 'courier_base', 'courier_per_km', 'courier_night_from', 'courier_night_to', 'courier_night_mult', 'name', 'address', 'phone', 'hours', 'lat', 'lng', 'fee', 'free_over', 'card', 'card_holder', 'tg'];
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

/* ================= XODIMLAR: oshpaz va kuryer ================= */
let webpush = null; try { webpush = require('web-push'); if (env.VAPID_PUBLIC && env.VAPID_PRIVATE) webpush.setVapidDetails(env.VAPID_SUBJECT || 'mailto:admin@nano.burger', env.VAPID_PUBLIC, env.VAPID_PRIVATE); else webpush = null; } catch { webpush = null; }
const scr = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 64, (e, k) => e ? no(e) : ok(k.toString('hex'))));
const shmac = m => crypto.createHmac('sha256', (env.ADMIN_PASSWORD || '') + '|staff').update(m).digest('hex');
const sToken = s => { const b = `${s.id}.${s.role}.${Date.now() + 30 * 864e5}`; return b + '.' + shmac(b); };
async function staffFrom(tok) {
  const a = String(tok || '').split('.'); if (a.length !== 4) return null;
  const b = a.slice(0, 3).join('.'); if (!(+a[2] > Date.now()) || !same(a[3], shmac(b))) return null;
  const s = (await q('SELECT * FROM staff WHERE id=$1', [+a[0]])).rows[0];
  return s && s.status === 'approved' && s.role === a[1] ? s : null;
}
const staffAuth = req => staffFrom((req.headers.authorization || '').replace('Bearer ', ''));
const hits = new Map();
const limited = ip => { const n = Date.now(), l = (hits.get(ip) || []).filter(t => n - t < 6e5); l.push(n); hits.set(ip, l); return l.length > 10; };
const pub = s => ({ id: s.id, role: s.role, name: s.name, phone: s.phone, login: s.login, online: s.online, earnings_total: s.earnings_total, push: !!s.push_subscription, tg: !!s.tg_chat });
const km = (a, b, c, d) => { const r = x => x * Math.PI / 180, h = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
const dayStart = () => { const off = (+env.TZ_OFFSET_H || 5) * 36e5; return Math.floor((Date.now() + off) / 864e5) * 864e5 - off; };
const distOf = (set, o) => o.lat != null && set.lat && set.lng ? Math.round(km(+set.lat, +set.lng, o.lat, o.lng) * 1.3 * 10) / 10 : 0;
function feeFor(set, dist) {          // haq = bazaviy + km*narx_km (bo'lmasa qat'iy courier_fee), kechqurun koeffitsient
  let f = (+set.courier_base || 0) + (+set.courier_per_km || 0) * dist; if (!(f > 0)) f = +set.courier_fee || 0;
  const h = new Date(Date.now() + (+env.TZ_OFFSET_H || 5) * 36e5).getUTCHours(), a = set.courier_night_from, b = set.courier_night_to;
  if (a != null && a !== '' && b != null && b !== '' && +set.courier_night_mult > 0 && (+a > +b ? (h >= +a || h < +b) : (h >= +a && h < +b))) f *= +set.courier_night_mult;
  return Math.round(f * 100) / 100;
}
async function notify(s, title, body) {      // Web Push + Telegram zaxira
  if (webpush && s.push_subscription) try { await webpush.sendNotification(JSON.parse(s.push_subscription), JSON.stringify({ title, body, url: '/#staff/' + s.role }), { TTL: 60, urgency: 'high' }); } catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await q('UPDATE staff SET push_subscription=NULL WHERE id=$1', [s.id]); }
  if (s.tg_chat) tg('sendMessage', { chat_id: s.tg_chat, text: `🔔 <b>${esc(title)}</b>\n${esc(body)}`, parse_mode: 'HTML', reply_markup: openBtn('Ochish') });
}
async function announce(oid, role) {           // taklif aylanasi: oshpaz - hammaga (60s), kuryer - masofa bo'yicha navbat bilan (30s)
  const o = (await q(`SELECT * FROM orders WHERE id=$1 AND status='approved'`, [oid])).rows[0];
  if (!o || (role === 'cook' ? (o.cook_id || o.stage !== 'confirmed') : (o.courier_id || o.stage !== 'ready'))) return;
  const set = await getSet(), n = (o.offered_count || 0) + 1;
  await q('UPDATE orders SET offered_count=$1,reoffer_at=$2 WHERE id=$3', [n, Date.now() + 20000, oid]);
  let l = (await q(`SELECT * FROM staff WHERE role=$1 AND status='approved' AND online=1`, [role])).rows;
  if (role === 'courier') {
    const act = Object.fromEntries((await q(`SELECT courier_id,COUNT(*) n FROM orders WHERE courier_id IS NOT NULL AND stage<>'delivered' AND status='approved' GROUP BY courier_id`)).rows.map(r => [r.courier_id, r.n]));
    l = l.filter(s => (act[s.id] || 0) < 2);
    const d = s => s.lat != null && set.lat && set.lng ? km(+set.lat, +set.lng, s.lat, s.lng) : 1e6;
    l.sort((a, b) => d(a) - d(b));
  }
  if (!l.length) return;
  const now = Date.now(), ttl = role === 'cook' ? 60000 : 30000;
  for (let i = 0; i < l.length; i++) {
    const first = role === 'cook' || i === 0;
    await q('INSERT INTO offers(order_id,role,staff_id,status,seq,round,expires_at,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [oid, role, l[i].id, first ? 'offered' : 'queued', i, n, first ? now + ttl : 0, now]);
    if (first) notify(l[i], role === 'cook' ? '🍔 Yangi buyurtma #' + oid : '🛵 Yangi yetkazish #' + oid, 'Ilovani oching va qabul qiling');
  }
  await q('UPDATE orders SET reoffer_at=0 WHERE id=$1', [oid]);
}
async function promote(oid) {                  // navbatdagi kuryerga o'tish
  const r = await q(`UPDATE offers SET status='offered',expires_at=$1 WHERE id=(SELECT id FROM offers WHERE order_id=$2 AND role='courier' AND status='queued' ORDER BY seq LIMIT 1) RETURNING staff_id`, [Date.now() + 30000, oid]);
  if (r.rowCount) { const s = (await q('SELECT * FROM staff WHERE id=$1', [r.rows[0].staff_id])).rows[0]; if (s) notify(s, '🛵 Yangi yetkazish #' + oid, 'Ilovani oching va qabul qiling'); }
}
async function tick() {
  const now = Date.now();
  for (const e of (await q(`UPDATE offers SET status='expired' WHERE status='offered' AND expires_at<$1 RETURNING order_id,role`, [now])).rows) if (e.role === 'courier') await promote(e.order_id);
  const os = (await q(`SELECT o.id,o.stage,o.offered_count FROM orders o WHERE o.status='approved' AND o.offered_count BETWEEN 1 AND 3 AND o.reoffer_at<=$1 AND ((o.stage='confirmed' AND o.cook_id IS NULL) OR (o.stage='ready' AND o.courier_id IS NULL)) AND NOT EXISTS(SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status IN('offered','queued') AND f.role=CASE WHEN o.stage='ready' THEN 'courier' ELSE 'cook' END)`, [now])).rows;
  for (const o of os) {
    const role = o.stage === 'ready' ? 'courier' : 'cook';
    if (o.offered_count < 3) await announce(o.id, role);
    else { await q('UPDATE orders SET offered_count=4 WHERE id=$1', [o.id]); if ((await q(`SELECT 1 FROM staff WHERE role=$1 AND status='approved'`, [role])).rowCount) tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: `⚠️ #${o.id}: ${role === 'cook' ? 'oshpaz' : 'kuryer'} topilmadi (3 aylana). Admin paneldan qo‘lda hal qiling.` }); }
  }
}
const STEPS = ['accepted', 'to_rest', 'picked', 'delivering', 'arrived', 'delivered'];
async function staffApi(req, res, u, p, M) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim(), now = Date.now();
  if (p === '/api/staff/vapid') return send(res, { key: webpush ? env.VAPID_PUBLIC : '' });
  if (p === '/api/staff/register' && M === 'POST') {
    if (limited(ip)) return send(res, { error: 'Ko‘p urinish, keyinroq urining' }, 429);
    const b = await readBody(req), role = ['cook', 'courier'].includes(b.role) ? b.role : '', name = String(b.name || '').trim().slice(0, 60), phone = String(b.phone || '').trim().slice(0, 30), login = String(b.login || '').trim().toLowerCase(), pw = String(b.password || '');
    if (!role || !name || phone.replace(/\D/g, '').length < 7 || !/^[a-z0-9_.-]{3,30}$/.test(login) || pw.length < 6 || pw.length > 100) return send(res, { error: 'Maydonlarni to‘g‘ri to‘ldiring (login: 3+ lotin harf/raqam, parol: 6+ belgi)' }, 400);
    const salt = crypto.randomBytes(16).toString('hex');
    try { await q('INSERT INTO staff(role,name,phone,login,pass_hash,pass_salt,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [role, name, phone, login, await scr(pw, salt), salt, now]); } catch { return send(res, { error: 'Bu login band' }, 409); }
    tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: `👤 Yangi ${role === 'cook' ? 'oshpaz' : 'kuryer'} arizasi: ${esc(name)} (${esc(login)}). Admin panel → Xodimlar.`, parse_mode: 'HTML' });
    return send(res, { ok: true });
  }
  if (p === '/api/staff/login' && M === 'POST') {
    if (limited(ip)) return send(res, { error: '10 daqiqada ko‘p urinish. Keyinroq urining' }, 429);
    const b = await readBody(req), s = (await q('SELECT * FROM staff WHERE login=$1', [String(b.login || '').trim().toLowerCase()])).rows[0];
    const h = await scr(String(b.password || ''), s ? s.pass_salt : '00');
    if (!s || !same(h, s.pass_hash)) return send(res, { error: 'Login yoki parol xato' }, 401);
    if (s.role !== b.role) return send(res, { error: 'Bu hisob boshqa bo‘limga tegishli' }, 403);
    if (s.status === 'pending') return send(res, { error: 'Admin tasdiqlashini kuting', pending: true }, 403);
    if (s.status === 'blocked') return send(res, { error: 'Hisob bloklangan' }, 403);
    return send(res, { token: sToken(s), me: pub(s) });
  }
  const s = await staffAuth(req); if (!s) return send(res, { error: 'unauthorized' }, 401);
  const set = await getSet();
  if (p === '/api/staff/me') return send(res, pub(s));
  if (p === '/api/staff/online' && M === 'POST') {
    const b = await readBody(req), on = b.online ? 1 : 0;
    if (!on && s.role === 'courier' && (await q(`SELECT 1 FROM orders WHERE courier_id=$1 AND stage<>'delivered' AND status='approved'`, [s.id])).rowCount) return send(res, { error: 'Faol buyurtma bor' }, 409);
    await q('UPDATE staff SET online=$1,last_seen=$2 WHERE id=$3', [on, now, s.id]);
    return send(res, { online: on });
  }
  if (p === '/api/staff/push' && M === 'POST') {
    const b = await readBody(req), j = JSON.stringify(b.sub || null);
    if (!b.sub || !b.sub.endpoint || j.length > 4000) return send(res, { error: 'bad' }, 400);
    await q('UPDATE staff SET push_subscription=$1 WHERE id=$2', [j, s.id]); return send(res, { ok: true });
  }
  if (p === '/api/staff/loc' && M === 'POST') {
    const b = await readBody(req), la = +b.lat, ln = +b.lng;
    if (b.lat == null || b.lng == null || !(Math.abs(la) <= 90 && Math.abs(ln) <= 180)) return send(res, { error: 'bad' }, 400);
    await q('UPDATE staff SET lat=$1,lng=$2,loc_at=$3,last_seen=$3 WHERE id=$4', [la, ln, now, s.id]);
    if (s.role === 'courier') for (const r of (await q(`UPDATE orders SET courier_lat=$1,courier_lng=$2,courier_at=$3 WHERE courier_id=$4 AND status='approved' AND stage<>'delivered' RETURNING id`, [la, ln, now, s.id])).rows) seen.set(r.id, now);
    return send(res, { ok: true });
  }
  if (p === '/api/staff/events') {
    await q('UPDATE staff SET last_seen=$1 WHERE id=$2', [now, s.id]);
    const ds = dayStart(), offers = (await q(`SELECT f.id fid,f.expires_at,o.* FROM offers f JOIN orders o ON o.id=f.order_id WHERE f.staff_id=$1 AND f.status='offered' AND f.expires_at>$2 AND o.status='approved'`, [s.id, now])).rows.map(r => {
      const d = distOf(set, r), v = { id: r.fid, oid: r.id, role: s.role, left: r.expires_at - now, note: r.note };
      if (s.role === 'cook') v.items = JSON.parse(r.items).map(i => ({ name: i.name, qty: i.qty, size: i.size })); else Object.assign(v, { raddr: set.address || '', caddr: r.address, km: d, min: Math.max(3, Math.round(d * 2.5)), total: r.total, pay: r.payment, fee: feeFor(set, d) });
      return v;
    });
    let active, hist, today;
    if (s.role === 'cook') {
      const fmt = r => ({ id: r.id, note: r.note, items: JSON.parse(r.items).map(i => ({ name: i.name, qty: i.qty, size: i.size })), at: r.ready_at || r.stage_at });
      active = (await q(`SELECT * FROM orders WHERE cook_id=$1 AND stage='preparing' AND status='approved' ORDER BY stage_at`, [s.id])).rows.map(fmt);
      hist = (await q(`SELECT * FROM orders WHERE cook_id=$1 AND ready_at>=$2 ORDER BY ready_at DESC LIMIT 50`, [s.id, ds])).rows.map(fmt); today = { n: hist.length, sum: 0 };
    } else {
      active = (await q(`SELECT * FROM orders WHERE courier_id=$1 AND stage<>'delivered' AND status='approved' ORDER BY stage_at`, [s.id])).rows.map(r => { seen.set(r.id, now); const d = distOf(set, r); return { id: r.id, name: r.name, address: r.address, note: r.note, lat: r.lat, lng: r.lng, total: r.total, pay: r.payment, fee: r.courier_fee, cstep: r.cstep || 'accepted', km: d, items: JSON.parse(r.items).map(i => ({ name: i.name, qty: i.qty })) }; });
      hist = (await q(`SELECT id,total,courier_fee fee,stage_at at FROM orders WHERE courier_id=$1 AND stage='delivered' AND stage_at>=$2 ORDER BY stage_at DESC LIMIT 50`, [s.id, ds])).rows;
      today = { n: hist.length, sum: hist.reduce((a, r) => a + (+r.fee || 0), 0) };
    }
    return send(res, { cur: CUR, now, me: pub(s), offers, active, hist, today, rlat: set.lat, rlng: set.lng, raddr: set.address || '' });
  }
  if (p === '/api/staff/offer' && M === 'POST') {
    const b = await readBody(req), f = (await q('SELECT * FROM offers WHERE id=$1 AND staff_id=$2', [+b.id, s.id])).rows[0];
    if (!f) return send(res, { error: 'not found' }, 404);
    if (b.act === 'reject') { const r = await q(`UPDATE offers SET status='rejected' WHERE id=$1 AND status='offered'`, [f.id]); if (r.rowCount && f.role === 'courier') await promote(f.order_id); return send(res, { ok: true }); }
    if (f.status !== 'offered' || f.expires_at < now) return send(res, { won: false });
    let r;
    if (f.role === 'cook') r = await q(`UPDATE orders SET cook_id=$1,stage='preparing',stage_at=$2 WHERE id=$3 AND cook_id IS NULL AND status='approved' AND stage='confirmed'`, [s.id, now, f.order_id]);
    else {
      const o = (await q('SELECT * FROM orders WHERE id=$1', [f.order_id])).rows[0];
      r = await q(`UPDATE orders SET courier_id=$1,courier=$2,courier_phone=$3,courier_fee=$4,cstep='accepted',stage_at=$5 WHERE id=$6 AND courier_id IS NULL AND status='approved' AND stage='ready'`, [s.id, s.name, s.phone, feeFor(set, distOf(set, o)), now, f.order_id]);
    }
    if (!r.rowCount) { await q(`UPDATE offers SET status='cancelled' WHERE id=$1`, [f.id]); return send(res, { won: false }); }
    await q(`UPDATE offers SET status=CASE WHEN id=$1 THEN 'accepted' ELSE 'cancelled' END WHERE order_id=$2 AND role=$3 AND status IN('offered','queued')`, [f.id, f.order_id, f.role]);
    return send(res, { won: true });
  }
  if (p === '/api/staff/cook/ready' && M === 'POST' && s.role === 'cook') {
    const b = await readBody(req), r = await q(`UPDATE orders SET stage='ready',ready_at=$1,stage_at=$1,offered_count=0,reoffer_at=0 WHERE id=$2 AND cook_id=$3 AND stage='preparing' AND status='approved'`, [now, String(b.id), s.id]);
    if (!r.rowCount) return send(res, { error: 'forbidden' }, 403);
    announce(String(b.id), 'courier').catch(console.error);
    return send(res, { ok: true });
  }
  if (p === '/api/staff/courier/step' && M === 'POST' && s.role === 'courier') {
    const b = await readBody(req), o = (await q(`SELECT * FROM orders WHERE id=$1 AND courier_id=$2 AND status='approved'`, [String(b.id), s.id])).rows[0];
    if (!o) return send(res, { error: 'forbidden' }, 403);
    const cur = o.cstep || 'accepted', nx = STEPS[STEPS.indexOf(cur) + 1];
    if (!nx) return send(res, { error: 'done' }, 409);
    const r = await q(`UPDATE orders SET cstep=$1::text,stage=CASE WHEN $1::text IN('delivering','arrived','delivered') THEN $1::text ELSE stage END,courier_arrived=CASE WHEN $1::text='arrived' THEN $2 ELSE courier_arrived END,courier_lat=CASE WHEN $1::text='delivered' THEN NULL ELSE courier_lat END,courier_lng=CASE WHEN $1::text='delivered' THEN NULL ELSE courier_lng END,stage_at=$2,eta=COALESCE(NULLIF($3,''),eta) WHERE id=$4 AND courier_id=$5 AND COALESCE(NULLIF(cstep,''),'accepted')=$6`, [nx, now, String(b.eta || '').slice(0, 20), o.id, s.id, cur]);
    if (r.rowCount && nx === 'delivered') { await q('UPDATE staff SET earnings_total=earnings_total+$1 WHERE id=$2', [+o.courier_fee || 0, s.id]); tg('sendMessage', { chat_id: env.GROUP_CHAT_ID, text: `📦 #${o.id} yetkazildi (${esc(s.name)})`, parse_mode: 'HTML' }); }
    return send(res, { ok: !!r.rowCount, cstep: nx });
  }
  return send(res, { error: 'not found' }, 404);
}
/* ================= /XODIMLAR ================= */

/* ---- http ---- */
const readBody = req => new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > 2e5) { req.destroy(); no(new Error('big')); } }); req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(e); } }); });
const send = (res, d, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
const HTML = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')].find(f => fs.existsSync(f));

async function api(req, res, u) {
  const p = u.pathname, M = req.method;
  if (p.startsWith('/api/staff/')) return staffApi(req, res, u, p, M);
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
    const b = await readBody(req), o = (await q(`SELECT name FROM orders WHERE id=$1 AND status='approved'`, [String(b.order || '')])).rows[0];
    if (!o) return send(res, { error: 'order' }, 400);
    const r = await q('INSERT INTO reviews(order_id,name,rating,text,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT (order_id) DO NOTHING', [b.order, o.name, Math.min(5, Math.max(1, Math.floor(+b.rating || 5))), String(b.text || '').slice(0, 300), Date.now()]);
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
    if (b.promo) { const pr = (await q('SELECT code,percent FROM promos WHERE code=$1 AND active=1', [String(b.promo).trim().toUpperCase()])).rows[0]; if (pr) { discount = total * pr.percent / 100; promo = pr.code; } }
    const fee = (+set.free_over > 0 && total - discount >= +set.free_over) ? 0 : (+set.fee || 0);
    total = total - discount + fee;
    const lat = Number.isFinite(+b.lat) && b.lat !== '' && b.lat != null ? +b.lat : null, lng = lat != null && Number.isFinite(+b.lng) ? +b.lng : null;
    const o = { id: crypto.randomUUID().slice(0, 8).toUpperCase(), name, phone, address, note: String(b.note || '').slice(0, 300), items: JSON.stringify(items), total, delivery_fee: fee, discount, promo, payment: b.payment === 'card' ? 'card' : 'cash', lat, lng, created_at: Date.now() };
    await q('INSERT INTO orders(id,name,phone,address,note,items,total,created_at,delivery_fee,discount,promo,payment,lat,lng) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)', [o.id, o.name, o.phone, o.address, o.note, o.items, o.total, o.created_at, o.delivery_fee, o.discount, o.promo, o.payment, o.lat, o.lng]);
    await tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: '🆕 ' + orderText(o), parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '✅ Tasdiqlash', callback_data: 'ok:' + o.id }, { text: '❌ Rad etish', callback_data: 'no:' + o.id }]] } });
    return send(res, { id: o.id, total });
  }
  if (p === '/api/order' && M === 'GET') {
    const ids = (u.searchParams.get('id') || '').split(',').slice(0, 30);
    return send(res, (await q(`SELECT id,status,stage,stage_at,eta,courier,courier_phone,total,delivery_fee,discount,created_at,items,lat,lng,CASE WHEN stage IN ('delivering','arrived') THEN courier_lat END courier_lat,CASE WHEN stage IN ('delivering','arrived') THEN courier_lng END courier_lng,courier_at,courier_arrived FROM orders WHERE id = ANY($1)`, [ids])).rows);
  }
  if (p === '/api/ice') {
    const ice = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
    if (env.TURN_URL) ice.push({ urls: env.TURN_URL.split(',').map(x => x.trim()), username: env.TURN_USER || '', credential: env.TURN_PASS || '' });
    return send(res, { iceServers: ice });
  }
  if (p === '/api/call/send' && M === 'POST') {
    const b = await readBody(req), me = b.me === 'k' ? 'k' : 'c', m = b.msg || {};
    if (!(await okRole(b.o, me, b.t))) return send(res, { error: 'forbidden' }, 403);
    if (!['ring', 'answer', 'cand', 'bye', 'decline', 'busy'].includes(m.type)) return send(res, { error: 'bad' }, 400);
    const clean = { type: m.type, cid: String(m.cid || '').slice(0, 20) };
    if (typeof m.sdp === 'string' && m.sdp.length < 30000) clean.sdp = m.sdp;
    if (m.c && JSON.stringify(m.c).length < 3000) clean.c = m.c;
    cpush(String(b.o), me === 'k' ? 'c' : 'k', clean);
    return send(res, { ok: true });
  }
  if (p === '/api/call/poll' && M === 'GET') {
    const o = u.searchParams.get('o') || '', me = u.searchParams.get('me') === 'k' ? 'k' : 'c', t = u.searchParams.get('t') || '';
    if (!(await okRole(o, me, t))) return send(res, { error: 'forbidden' }, 403);
    return send(res, { msgs: await cpoll(o, me, res) });
  }
  if (p === '/api/courier/order' && M === 'GET') {
    const o = u.searchParams.get('o') || '';
    if (!(await okRole(o, 'k', u.searchParams.get('t')))) return send(res, { error: 'forbidden' }, 403);
    const r = (await q('SELECT id,name,phone,address,note,items,total,payment,lat,lng,status,stage,courier,courier_phone,courier_arrived FROM orders WHERE id=$1', [o])).rows[0];
    return r ? send(res, r) : send(res, { error: 'not found' }, 404);
  }
  if (p.startsWith('/api/courier/') && M === 'POST') {
    const b = await readBody(req), id = String(b.o || '');
    if (!(await okRole(id, 'k', b.t))) return send(res, { error: 'forbidden' }, 403);
    if (p === '/api/courier/start') {
      const name = String(b.name || '').trim().slice(0, 60), phone = String(b.phone || '').trim().slice(0, 30);
      const r = await q(`UPDATE orders SET stage='delivering',stage_at=$1,courier=COALESCE(NULLIF($2,''),courier),courier_phone=COALESCE(NULLIF($3,''),courier_phone),courier_lat=NULL,courier_lng=NULL,courier_at=NULL,courier_arrived=NULL WHERE id=$4 AND status='approved' AND stage<>'delivered'`, [Date.now(), name, phone, id]);
      if (r.rowCount) tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: `🛵 #${id}: ${esc(name || 'kuryer')} yo‘lga chiqdi` });
      return send(res, { changed: r.rowCount });
    }
    if (p === '/api/courier/loc') {
      const lat = num(b.lat), lng = num(b.lng);
      if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180) || (lat === 0 && lng === 0)) return send(res, { error: 'bad coords' }, 400);
      const r = await q(`UPDATE orders SET courier_lat=$1,courier_lng=$2,courier_at=$3 WHERE id=$4 AND status='approved' AND stage IN ('delivering','arrived')`, [lat, lng, Date.now(), id]);
      return send(res, { ok: !!r.rowCount });
    }
    if (p === '/api/courier/arrived') {
      const r = await q(`UPDATE orders SET stage='arrived',stage_at=$1 WHERE id=$2 AND status='approved' AND stage='delivering'`, [Date.now(), id]);
      if (r.rowCount) tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: `📍 #${id}: kuryer manzilga yetib keldi` });
      return send(res, { changed: r.rowCount });
    }
    if (p === '/api/courier/done') {
      const r = await q(`UPDATE orders SET stage='delivered',stage_at=$1,courier_lat=NULL,courier_lng=NULL WHERE id=$2 AND status='approved'`, [Date.now(), id]);
      if (r.rowCount) tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: `✅ #${id} yetkazildi` });
      return send(res, { changed: r.rowCount });
    }
  }
  if (p.startsWith('/api/tg/')) {
    if (!env.WEBHOOK_SECRET || !same(p.slice(8), env.WEBHOOK_SECRET)) return send(res, {}, 403);
    const up = await readBody(req), m = up.message;
    if (m && m.chat && m.chat.type === 'private' && String(m.text || '').startsWith('/start')) {
      const arg = String(m.text).split(/\s+/)[1];
      if (arg) { const r = await q('UPDATE staff SET tg_chat=$1 WHERE login=$2 RETURNING name', [m.chat.id, arg.toLowerCase()]); if (r.rowCount) { await tg('sendMessage', { chat_id: m.chat.id, text: '✅ ' + r.rows[0].name + ', Telegram ulandi. Buyurtma takliflari shu yerga ham keladi.' }); return send(res, { ok: true }); } }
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
    const parts = String(cb.data).split(':'), act = parts[0], id = parts[1];
    const fromAdmin = String(cb.from.id) === String(env.ADMIN_CHAT_ID), inGroup = !!(cb.message && String(cb.message.chat.id) === String(env.GROUP_CHAT_ID));
    if (act === 'st') {                                    // status buttons: admin or the workers' group
      if (!fromAdmin && !inGroup) { await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Ruxsat yo‘q' }); return send(res, { ok: true }); }
      const stage = parts[2];
      if (!(stage in RANK)) return send(res, { ok: true });
      const ch = await setStage(id, stage);
      await tg('answerCallbackQuery', { callback_query_id: cb.id, text: ch ? 'Saqlandi' : 'Buyurtma topilmadi yoki tasdiqlanmagan' });
      if (ch) await tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: stageKb(id, stage) });
      return send(res, { ok: true });
    }
    if (!fromAdmin) { await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Ruxsat yo‘q' }); return send(res, { ok: true }); }
    if (act !== 'ok' && act !== 'no') return send(res, { ok: true });
    const done = await decide(id, act === 'ok' ? 'approved' : 'rejected');
    await tg('answerCallbackQuery', { callback_query_id: cb.id, text: done ? 'Saqlandi' : 'Allaqachon hal qilingan' });
    if (done) await tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: act === 'ok' ? stageKb(id, 'confirmed') : { inline_keyboard: [[{ text: '❌ Rad etildi', callback_data: 'x' }]] } });
    return send(res, { ok: true });
  }
  if (p === '/api/admin/login' && M === 'POST') {
    const { password } = await readBody(req);
    if (env.ADMIN_PASSWORD && same(String(password || ''), env.ADMIN_PASSWORD)) return send(res, { token: makeToken() });
    return send(res, { error: 'wrong password' }, 401);
  }
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(req)) return send(res, { error: 'unauthorized' }, 401);
    if (p === '/api/admin/orders') return send(res, (await q('SELECT * FROM orders ORDER BY created_at DESC LIMIT 200')).rows.map(r => ({ ...r, courier_tok: ctok(r.id) })));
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
      if (!['preparing', 'delivering', 'arrived', 'delivered'].includes(b.stage)) return send(res, { error: 'bad stage' }, 400);
      return send(res, { changed: await setStage(b.id, b.stage, b), tok: ctok(String(b.id)) });
    }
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
    if (p === '/api/admin/staff' && M === 'GET') return send(res, (await q(`SELECT id,role,name,phone,login,status,online,created_at,last_seen,earnings_total,(push_subscription IS NOT NULL) push,(tg_chat IS NOT NULL) tg FROM staff ORDER BY (status='pending') DESC,id DESC`)).rows);
    if (p === '/api/admin/staff/act' && M === 'POST') {
      const b = await readBody(req), id = +b.id, st = { approve: 'approved', unblock: 'approved', block: 'blocked' }[b.act];
      if (st) { await q('UPDATE staff SET status=$1,online=CASE WHEN $1=\'approved\' THEN online ELSE 0 END WHERE id=$2', [st, id]); return send(res, { ok: true }); }
      if (b.act === 'delete' || b.act === 'reject') { await q('DELETE FROM offers WHERE staff_id=$1', [id]); await q('DELETE FROM staff WHERE id=$1', [id]); return send(res, { ok: true }); }
      if (b.act === 'reset') { const pw = crypto.randomBytes(5).toString('hex'), salt = crypto.randomBytes(16).toString('hex'); await q('UPDATE staff SET pass_hash=$1,pass_salt=$2 WHERE id=$3', [await scr(pw, salt), salt, id]); return send(res, { password: pw }); }
      return send(res, { error: 'bad' }, 400);
    }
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
      const spend = (await q(`SELECT COUNT(*) n FROM staff WHERE status='pending'`)).rows[0].n;
      return send(res, { today: { n: tn, sum: ts }, month: { n: mn, sum: ms }, pending: pend, spend, subs, days, cats: Object.entries(cats).map(([name, sum]) => ({ name, sum })).sort((a, b) => b.sum - a.sum), top: Object.entries(top).map(([name, v]) => ({ name, ...v })).sort((a, b) => b.qty - a.qty).slice(0, 5), currency: CUR });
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

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname.startsWith('/api/')) return await api(req, res, u);
    if (u.pathname.startsWith('/img/')) {
      const n = path.basename(u.pathname), f = path.join(__dirname, 'public', 'img', n), ct = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }[path.extname(n)];
      if (!ct || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': ct, 'cache-control': 'public, max-age=86400' });
      return fs.createReadStream(f).on('error', () => res.end()).pipe(res);
    }
    const AST = { '/sw.js': 'application/javascript; charset=utf-8', '/manifest.json': 'application/manifest+json', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png', '/xodim.html': 'text/html; charset=utf-8' }[u.pathname];
    if (AST) {
      const f = path.join(__dirname, 'public', u.pathname.slice(1));
      if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': AST, 'cache-control': /\.(js|html)$/.test(u.pathname) ? 'no-cache' : 'public, max-age=86400', 'service-worker-allowed': '/' });
      return fs.createReadStream(f).on('error', () => res.end()).pipe(res);
    }
    if (u.pathname === '/welcome.png' || u.pathname === '/image.png') {
      const n = u.pathname.slice(1), f = [path.join(__dirname, 'public', n), path.join(__dirname, n)].find(x => fs.existsSync(x));
      if (!f) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600' });
      return fs.createReadStream(f).on('error', () => res.end()).pipe(res);
    }
    if (!HTML) { res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('index.html topilmadi: repo ichida public/index.html bo\'lishi kerak'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    fs.createReadStream(HTML).on('error', () => res.end()).pipe(res);
  } catch (e) { console.error(e); if (!res.headersSent) send(res, { error: 'server error' }, 500); }
}).listen(PORT, async () => {
  console.log('listening on', PORT);
  try { await init(); } catch (e) { console.error('DB init failed', e.message); }
  setInterval(() => tick().catch(e => console.error('tick', e.message)), 2000);
  const dom = env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN && 'https://' + env.RAILWAY_PUBLIC_DOMAIN);
  if (env.BOT_TOKEN && env.WEBHOOK_SECRET && dom) console.log('setWebhook:', JSON.stringify(await tg('setWebhook', { url: `${dom}/api/tg/${env.WEBHOOK_SECRET}` })));
});
