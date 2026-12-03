/* NANO BURGER backend — Node.js + PostgreSQL (Railway)
 * Env: DATABASE_URL, BOT_TOKEN, ADMIN_PASSWORD, WEBHOOK_SECRET, ADMIN_CHAT_ID, GROUP_CHAT_ID
 * Railway sets PORT and RAILWAY_PUBLIC_DOMAIN automatically. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
// Load local .env when running outside Railway; platform variables always take priority.
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
  if (m && !m[1].startsWith('#') && process.env[m[1]] == null) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
}
const { Pool, types } = require('pg');
types.setTypeParser(20, Number);                       // BIGINT -> number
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
  await q(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS courier_lat DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS courier_lng DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS courier_at BIGINT`);
  await q(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_type TEXT DEFAULT 'delivery', ADD COLUMN IF NOT EXISTS scheduled_for TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS delivered_code TEXT DEFAULT ''`);
  await q(`ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_qty INTEGER DEFAULT -1`);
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
  return `<b>Order #${o.id}</b>\n${items}\n\n<b>Total: ${CUR}${(+o.total).toFixed(2)}</b>\n👤 ${esc(o.name)}\n📞 ${esc(o.phone)}\n📍 ${esc(o.address)}${o.lat ? `\n🗺 https://maps.google.com/?q=${o.lat},${o.lng}` : ''}\n💳 ${o.payment === 'card' ? 'Karta' : 'Naqd'}${+o.delivery_fee ? `\n🚚 ${CUR}${(+o.delivery_fee).toFixed(2)}` : ''}${+o.discount ? `\n🏷 -${CUR}${(+o.discount).toFixed(2)} (${esc(o.promo)})` : ''}${o.delivery_type === 'pickup' ? '\n🏪 Restorandan olib ketish' : ''}${o.scheduled_for ? `\n🕒 ${esc(o.scheduled_for)}` : ''}${o.note ? `\n💬 ${esc(o.note)}` : ''}`;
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
  }
  return true;
}

/* ---- courier token / links / stages ---- */
const ctok = id => hmac('c|' + id).slice(0, 20);
const appUrl = () => env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN && 'https://' + env.RAILWAY_PUBLIC_DOMAIN) || '';
const courierLink = id => appUrl() ? `${appUrl()}/#courier/${id}.${ctok(id)}` : '';
const STG = [['preparing', '👨‍🍳 Tayyorlanmoqda'], ['ready', '✅ Tayyor'], ['delivering', '🛵 Yo‘lda'], ['delivered', '✅ Yetkazildi']];
const RANK = { confirmed: 0, preparing: 1, ready: 2, delivering: 3, delivered: 4 };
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
    const r = b.image ? await tg('sendPhoto', { chat_id: s.chat_id, photo: b
