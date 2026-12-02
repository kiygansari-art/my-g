/* lib.js — server.js uchun yordamchi modul (server.js uni require('./lib') qiladi).
 * Ichida: newToken, makeLimiter, SEC_HEADERS  +  kuryer/oshpaz uchun qo'shimcha API
 * (statistika, stop-list). server.js ni o'zgartirish SHART EMAS. */
const http = require('http'), crypto = require('crypto');
const env = process.env;

/* standart qiymatlar (Railway Variables ustun turadi). Token va parol bu yerga yozilmaydi. */
env.CURRENCY = env.CURRENCY || 'UZS';
env.ADMIN_CHAT_ID = env.ADMIN_CHAT_ID || '7353900386';
env.GROUP_CHAT_ID = env.GROUP_CHAT_ID || '-1005794681314';

/* kuzatuv tokeni: taxmin qilib bo'lmaydigan, 64 belgi */
const newToken = () => crypto.randomBytes(32).toString('hex');

/* oddiy rate-limit: makeLimiter(max, oyna_ms)(ip) -> true bo'lsa limit oshgan */
const makeLimiter = (max, ms) => {
  const hits = new Map();
  setInterval(() => { const n = Date.now(); for (const [k, a] of hits) if (!a.some(t => n - t < ms)) hits.delete(k); }, 60e3).unref();
  return ip => { const n = Date.now(), a = (hits.get(ip) || []).filter(t => n - t < ms); a.push(n); hits.set(ip, a); return a.length > max; };
};

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(self), camera=(), microphone=()',
  'Strict-Transport-Security': 'max-age=15552000',
};

/* ---- kuryer / oshpaz qo'shimcha API (server.js dagi http.createServer oldidan ulanadi) ---- */
let pool;
const db = () => pool || (pool = new (require('pg').Pool)({ max: 3, idleTimeoutMillis: 30000, connectionString: env.DATABASE_URL, ssl: env.DATABASE_URL && !/localhost|\.internal/.test(env.DATABASE_URL) ? { rejectUnauthorized: false } : false }));
const hmac = m => crypto.createHmac('sha256', (env.ADMIN_PASSWORD || '') + '|nano').update(m).digest('hex');
const same = (a, b) => { const h = s => crypto.createHash('sha256').update(String(s)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
async function staff(req, role) {                          // server.js dagi staffAuth bilan bir xil token formati
  const [id, e, sig] = (req.headers.authorization || '').replace('Bearer ', '').split('.');
  if (!id || !e || !sig || +e < Date.now() || !same(sig, hmac('staff|' + id + '.' + e))) return null;
  const r = (await db().query('SELECT id,role,status FROM staff WHERE id=$1', [+id])).rows[0];
  return r && r.status === 'active' && r.role === role ? r : null;
}
const out = (res, d, s = 200) => { for (const [k, v] of Object.entries(SEC_HEADERS)) res.setHeader(k, v); res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
const body = req => new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > 1e4) { req.destroy(); no(new Error('big')); } }); req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(e); } }); });
const ROUTES = { '/api/courier/stats': 'courier', '/api/cook/stats': 'cook', '/api/cook/menu': 'cook', '/api/cook/stop': 'cook' };
async function extra(req, res) {
  const p = new URL(req.url, 'http://x').pathname, role = ROUTES[p];
  if (!role) return false;
  try {
    const me = await staff(req, role);
    if (!me) { out(res, { error: 'unauthorized' }, 401); return true; }
    const day = Date.now() - 864e5, q = (s, a) => db().query(s, a);
    if (p === '/api/courier/stats') {
      const f = async (w, a) => (await q(`SELECT COUNT(*)::int n,COALESCE(SUM(delivery_fee),0) s FROM orders WHERE courier_id=$1 AND stage='delivered'${w}`, a)).rows[0];
      out(res, { today: await f(' AND stage_at>$2', [me.id, day]), all: await f('', [me.id]),
        hist: (await q(`SELECT id,address,delivery_fee,stage_at FROM orders WHERE courier_id=$1 AND stage='delivered' ORDER BY stage_at DESC LIMIT 15`, [me.id])).rows });
    } else if (p === '/api/cook/stats') {
      out(res, (await q(`SELECT COUNT(*) FILTER (WHERE stage='delivering')::int way, COUNT(*) FILTER (WHERE stage='delivered' AND stage_at>$1)::int done FROM orders WHERE status='approved'`, [day])).rows[0]);
    } else if (p === '/api/cook/menu') {
      out(res, (await q('SELECT id,name,active FROM products ORDER BY category,id')).rows);
    } else if (req.method === 'POST') {
      const b = await body(req); await q('UPDATE products SET active=$1 WHERE id=$2', [b.active ? 1 : 0, +b.id]); out(res, { ok: true });
    } else out(res, { error: 'method' }, 405);
  } catch (e) { console.error(JSON.stringify({ level: 'error', msg: 'lib.extra', err: e.message })); if (!res.headersSent) out(res, { error: 'server error' }, 500); }
  return true;
}
const orig = http.createServer.bind(http);                  // server.js http.createServer ni chaqirganda extra API oldin tekshiriladi
http.createServer = (...a) => { const h = a[a.length - 1]; if (typeof h !== 'function') return orig(...a); a[a.length - 1] = (req, res) => { extra(req, res).then(done => { if (!done) return h(req, res); }, () => h(req, res)); }; return orig(...a); };


/* ---- Avto-tasdiqlash: yangi buyurtma darrov guruhga va oshpazga boradi (o'chirish: AUTO_APPROVE=0) ---- */
const tg = (m, b) => fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${m}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json()).catch(() => ({}));
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const money = n => Math.round(+n || 0).toLocaleString('ru-RU') + ' ' + env.CURRENCY;
function orderMsg(o) {
  let it = []; try { it = JSON.parse(o.items); } catch {}
  return `<b>Yangi buyurtma №${o.id}</b>\n${it.map(i => `• ${esc(i.name)} × ${i.qty} = ${money(i.unit * i.qty)}`).join('\n')}\n\n<b>Jami: ${money(o.total)}</b>\nMijoz: ${esc(o.name)}\nTel: ${esc(o.phone)}\nManzil: ${esc(o.address)}${o.lat ? `\nXarita: https://maps.google.com/?q=${o.lat},${o.lng}` : ''}\nTo‘lov: ${o.payment === 'card' ? 'Karta' : 'Naqd'}${o.note ? `\nIzoh: ${esc(o.note)}` : ''}`;
}
let busyAuto = false;
async function autoApprove() {
  if (busyAuto || env.AUTO_APPROVE === '0' || !env.DATABASE_URL || !env.BOT_TOKEN) return;
  busyAuto = true;
  try {
    const now = Date.now();
    const rows = (await db().query(`UPDATE orders SET status='approved',decided_at=$1,stage='confirmed',stage_at=$1 WHERE status='pending' AND created_at<$2 RETURNING *`, [now, now - 1500])).rows;
    for (const o of rows) {
      await db().query(`INSERT INTO order_events(order_id,kind,actor,detail,at) VALUES($1,'status:approved','auto','',$2)`, [o.id, now]).catch(() => {});
      const g = await tg('sendMessage', { chat_id: env.GROUP_CHAT_ID, text: orderMsg(o), parse_mode: 'HTML' });
      if (!g.ok) await tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: `Buyurtma №${o.id} guruhga yuborilmadi: ${g.description || 'xato'}\nGROUP_CHAT_ID: ${env.GROUP_CHAT_ID}` });
    }
  } catch (e) { /* jadval hali tayyor emas bo'lishi mumkin */ } finally { busyAuto = false; }
}
setTimeout(() => setInterval(autoApprove, 2000).unref(), 15000).unref();

module.exports = { newToken, makeLimiter, SEC_HEADERS };
