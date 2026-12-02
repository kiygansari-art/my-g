/* lib.js — server.js uchun yordamchi modul (server.js uni require('./lib') qiladi).
 * Ichida: newToken, makeLimiter, SEC_HEADERS  +  kuryer/oshpaz uchun qo'shimcha API
 * (statistika, stop-list). server.js ni o'zgartirish SHART EMAS. */
const http = require('http'), crypto = require('crypto');
const fs = require('fs'), pth = require('path');
const env = process.env;

/* standart qiymatlar (Railway Variables ustun turadi). Token va parol bu yerga yozilmaydi. */
env.CURRENCY = env.CURRENCY || 'UZS';
if (env.PUBLIC_URL) { env.PUBLIC_URL = env.PUBLIC_URL.trim().replace(/\/+$/, ''); if (!/^https?:\/\//.test(env.PUBLIC_URL)) env.PUBLIC_URL = 'https://' + env.PUBLIC_URL; }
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
const appUrl = () => env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN && 'https://' + env.RAILWAY_PUBLIC_DOMAIN) || '';
const rsig = (id, act = 'ready') => crypto.createHmac('sha256', (env.ADMIN_PASSWORD || '') + '|ready').update(act + '|' + id).digest('hex').slice(0, 20);
const page = (res, t, s = 200) => { res.writeHead(s, { 'content-type': 'text/html; charset=utf-8' }); res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="font:18px system-ui;background:#0a0a0c;color:#fff;display:grid;place-items:center;min-height:100vh;text-align:center;padding:20px"><div>${t}</div>`); };
const ROUTES = { '/api/courier/stats': 'courier', '/api/cook/stats': 'cook', '/api/cook/menu': 'cook', '/api/cook/stop': 'cook' };
const dlim = makeLimiter(6, 10 * 60e3);
async function extra(req, res) {
  const u = new URL(req.url, 'http://x'), p = u.pathname, role = ROUTES[p];
  const sm = p.match(/^\/(premium\.(?:js|css))$/);                       // public/premium.js ni berish (server.js hamma narsani index.html deb qaytaradi)
  if (sm) { const f = pth.join(__dirname, 'public', sm[1]); if (fs.existsSync(f)) { res.writeHead(200, { 'content-type': sm[1].endsWith('js') ? 'application/javascript; charset=utf-8' : 'text/css; charset=utf-8', 'cache-control': 'no-cache' }); fs.createReadStream(f).pipe(res); return true; } }
  if ((p === '/api/ok' || p === '/api/no') && req.method === 'GET') {   // guruhdagi "Tasdiqlash"/"Rad etish" havola tugmalari (webhook kerak emas)
    const act = p.slice(5), id = String(u.searchParams.get('id') || '').slice(0, 20), sg = String(u.searchParams.get('s') || ''), yes = act === 'ok';
    if (!env.ADMIN_PASSWORD || !id || !same(sg, rsig(id, act))) { page(res, 'Havola yaroqsiz', 403); return true; }
    try {
      const r = await db().query(yes ? `UPDATE orders SET status='approved',decided_at=$1,stage='ready',stage_at=$1 WHERE id=$2 AND status='pending' RETURNING grp_msg` : `UPDATE orders SET status='rejected',decided_at=$1,stage='',stage_at=$1 WHERE id=$2 AND status='pending' RETURNING grp_msg`, [Date.now(), id]);
      if (r.rowCount) {
        await db().query(`INSERT INTO order_events(order_id,kind,actor,detail,at) VALUES($1,$2,'group','',$3)`, [id, yes ? 'status:approved' : 'status:rejected', Date.now()]).catch(() => {});
        if (r.rows[0].grp_msg) await tg('editMessageReplyMarkup', { chat_id: env.GROUP_CHAT_ID, message_id: r.rows[0].grp_msg, reply_markup: { inline_keyboard: [[{ text: yes ? 'Tasdiqlandi, kuryerlarga yuborildi' : 'Rad etildi', callback_data: 'x' }]] } });
        await tg('sendMessage', { chat_id: env.GROUP_CHAT_ID, text: `Buyurtma №${id} ${yes ? 'tasdiqlandi va kuryerlarga yuborildi' : 'rad etildi'}` });
        if (String(env.ADMIN_CHAT_ID) !== String(env.GROUP_CHAT_ID)) await tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: `Buyurtma №${id} guruhda ${yes ? 'tasdiqlandi' : 'rad etildi'}` });
      }
      page(res, r.rowCount ? `<h1>№${esc(id)}</h1><p>${yes ? 'Tasdiqlandi, kuryerlarga yuborildi' : 'Rad etildi'}</p>` : `<h1>№${esc(id)}</h1><p>Bu buyurtma bo‘yicha qaror allaqachon qabul qilingan</p>`);
    } catch { page(res, 'Xatolik', 500); }
    return true;
  }
  if (p === '/api/ready' && req.method === 'GET') {                      // guruhdagi "Tayyor" tugmasi (havola) -> kuryerlarga
    const id = String(u.searchParams.get('id') || '').slice(0, 20), sg = String(u.searchParams.get('s') || '');
    if (!env.ADMIN_PASSWORD || !id || !same(sg, rsig(id))) { page(res, 'Havola yaroqsiz', 403); return true; }
    try {
      const r = await db().query(`UPDATE orders SET stage='ready',stage_at=$1 WHERE id=$2 AND status='approved' AND stage IN ('confirmed','preparing') AND courier_id IS NULL`, [Date.now(), id]);
      if (r.rowCount) await db().query(`INSERT INTO order_events(order_id,kind,actor,detail,at) VALUES($1,'stage:ready','group','',$2)`, [id, Date.now()]).catch(() => {});
      page(res, r.rowCount ? `<h1>№${esc(id)}</h1><p>Kuryerlarga yuborildi</p>` : `<h1>№${esc(id)}</h1><p>Bu buyurtma allaqachon yuborilgan yoki bekor qilingan</p>`);
    } catch { page(res, 'Xatolik', 500); }
    return true;
  }
  if (p === '/diag') { page(res, '<h2>Diagnostika</h2><input id=p type=password placeholder="Admin paroli" style="padding:12px;border-radius:10px"> <button id=b style="padding:12px;border-radius:10px">Tekshirish</button><pre id=o style="text-align:left;white-space:pre-wrap;margin-top:16px"></pre><script>b.onclick=async()=>{o.textContent="Tekshirilmoqda...";const r=await fetch("/api/diag",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({password:p.value})});o.textContent=r.ok?(await r.json()).lines.join("\\n"):"Parol xato yoki juda ko‘p urinish"}</script>'); return true; }
  if (p === '/api/diag' && req.method === 'POST') {
    try {
      const b = await body(req);
      if (dlim(String(req.headers['x-forwarded-for'] || req.socket.remoteAddress)) || !env.ADMIN_PASSWORD || !same(b.password || '', env.ADMIN_PASSWORD)) { out(res, { error: 'no' }, 403); return true; }
      const L = [], ok = (c, t) => L.push((c ? 'OK    ' : 'XATO  ') + t), q = (s, a) => db().query(s, a);
      ok(!!env.BOT_TOKEN, 'BOT_TOKEN o‘rnatilgan'); ok(!!env.WEBHOOK_SECRET, 'WEBHOOK_SECRET o‘rnatilgan'); ok(!!appUrl(), 'PUBLIC_URL/domen: ' + (appUrl() || 'yo‘q'));
      const me = await tg('getMe', {}); ok(me.ok, 'Bot: ' + (me.ok ? '@' + me.result.username : (me.description || 'token xato')));
      const wh = await tg('getWebhookInfo', {}); ok(wh.ok && !!wh.result.url, 'Webhook: ' + (wh.result && wh.result.url ? 'ulangan' : 'ulanmagan') + (wh.result && wh.result.last_error_message ? ' | oxirgi xato: ' + wh.result.last_error_message : ''));
      const a = await tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: 'Diagnostika: admin xabari ishlayapti' }); ok(a.ok, 'Adminga xabar (ADMIN_CHAT_ID=' + env.ADMIN_CHAT_ID + '): ' + (a.ok ? 'yetib bordi' : (a.description || 'xato') + ' (admin botga /start yozganmi?)'));
      const g = await tg('sendMessage', { chat_id: env.GROUP_CHAT_ID, text: 'Diagnostika: guruhga xabar ishlayapti' }); ok(g.ok, 'Guruhga xabar (GROUP_CHAT_ID=' + env.GROUP_CHAT_ID + '): ' + (g.ok ? 'yetib bordi' : (g.description || 'xato') + ' (bot guruhda adminmi?)'));
      const pr = (await q('SELECT COUNT(*)::int n, COUNT(*) FILTER (WHERE price>0 AND active=1)::int ok FROM products')).rows[0]; ok(pr.ok > 0, `Mahsulotlar: ${pr.n} ta, narxi bor va faol: ${pr.ok} ta` + (pr.ok ? '' : ' (narxsiz mahsulot buyurtma qilinmaydi!)'));
      const st = (await q(`SELECT COUNT(*) FILTER (WHERE role='courier' AND status='active')::int c, COUNT(*) FILTER (WHERE role='courier' AND status='active' AND online=1)::int co, COUNT(*) FILTER (WHERE role='cook' AND status='active')::int k, COUNT(*) FILTER (WHERE status='pending')::int p FROM staff`)).rows[0];
      L.push(`INFO  Kuryer: ${st.c} faol (${st.co} online), oshpaz: ${st.k} faol, kutayotgan ariza: ${st.p}`);
      for (const o of (await q('SELECT id,status,stage,created_at FROM orders ORDER BY created_at DESC LIMIT 5')).rows) L.push(`INFO  Buyurtma №${o.id}: ${o.status} / ${o.stage || '-'} / ${new Date(+o.created_at).toLocaleString('uz', { timeZone: 'Asia/Tashkent' })}`);
      out(res, { lines: L });
    } catch (e) { out(res, { lines: ['XATO  ' + e.message] }); }
    return true;
  }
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


/* ---- Avto-tasdiqlash: yangi buyurtma darrov guruhga va oshpazga boradi (faqat AUTO_APPROVE=1 bo'lsa yoqiladi; standart: admin qo'lda tasdiqlaydi) ---- */
const tg = (m, b) => fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${m}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json()).catch(() => ({}));
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const money = n => Math.round(+n || 0).toLocaleString('ru-RU') + ' ' + env.CURRENCY;
function orderMsg(o) {
  let it = []; try { it = JSON.parse(o.items); } catch {}
  return `<b>Yangi buyurtma №${o.id}</b>\n${it.map(i => `• ${esc(i.name)} × ${i.qty} = ${money(i.unit * i.qty)}`).join('\n')}\n\n<b>Jami: ${money(o.total)}</b>\nMijoz: ${esc(o.name)}\nTel: ${esc(o.phone)}\nManzil: ${esc(o.address)}${o.lat ? `\nXarita: https://maps.google.com/?q=${o.lat},${o.lng}` : ''}\nTo‘lov: ${o.payment === 'card' ? 'Karta' : 'Naqd'}${o.note ? `\nIzoh: ${esc(o.note)}` : ''}`;
}
let busyAuto = false;
async function autoApprove() {
  if (busyAuto || env.AUTO_APPROVE !== '1' || !env.DATABASE_URL || !env.BOT_TOKEN) return;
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

const started = Date.now() - 10 * 60e3;
const link = (id, act) => `${appUrl()}/api/${act}?id=${encodeURIComponent(id)}&s=${rsig(id, act)}`;
let lastAlert = 0;
async function groupNew() {                                  // yangi buyurtma DARROV guruhga (tasdiqlash/rad etish havola tugmalari bilan)
  if (!env.DATABASE_URL || !env.BOT_TOKEN || !appUrl()) return;
  try {
    await db().query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS grp_msg BIGINT, ADD COLUMN IF NOT EXISTS grp_new BOOLEAN');
    const rows = (await db().query(`SELECT * FROM orders WHERE status='pending' AND grp_new IS NOT TRUE AND created_at>$1 ORDER BY created_at LIMIT 5`, [Date.now() - 6 * 3600e3])).rows;
    for (const o of rows) {
      if (!(await db().query('UPDATE orders SET grp_new=true WHERE id=$1 AND grp_new IS NOT TRUE', [o.id])).rowCount) continue;
      const g = await tg('sendMessage', { chat_id: env.GROUP_CHAT_ID, text: orderMsg(o), parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: 'Tasdiqlash: kuryerlarga yuborish', url: link(o.id, 'ok') }], [{ text: 'Rad etish', url: link(o.id, 'no') }]] } });
      if (g.ok) await db().query('UPDATE orders SET grp_msg=$1 WHERE id=$2', [g.result.message_id, o.id]);
      else {
        await db().query('UPDATE orders SET grp_new=NULL WHERE id=$1', [o.id]);
        if (Date.now() - lastAlert > 300e3) { lastAlert = Date.now(); await tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: `Buyurtma №${o.id} guruhga yuborilmadi: ${g.description || 'noma‘lum xato'}\nGROUP_CHAT_ID: ${env.GROUP_CHAT_ID}\nBot guruhda bormi va yozish ruxsati bormi? Tekshiruv: ${appUrl()}/diag` }); }
      }
    }
  } catch (e) { /* jadval hali tayyor emas */ }
}
async function groupButtons() {                              // admin tasdiqlagach guruhga "Tayyor" tugmali xabar (havola tugma, webhookka tegmaydi)
  if (!env.DATABASE_URL || !env.BOT_TOKEN || !appUrl()) return;
  try {
    await db().query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS grp_btn BOOLEAN');
    const rows = (await db().query(`SELECT id,items,address FROM orders WHERE status='approved' AND stage='confirmed' AND grp_btn IS NOT TRUE AND decided_at>$1 ORDER BY decided_at`, [started])).rows;
    for (const o of rows) {
      await db().query('UPDATE orders SET grp_btn=true WHERE id=$1', [o.id]);
      const url = `${appUrl()}/api/ready?id=${encodeURIComponent(o.id)}&s=${rsig(o.id)}`;
      await tg('sendMessage', { chat_id: env.GROUP_CHAT_ID, text: `Buyurtma №${o.id} tasdiqlandi. Tayyor bo‘lgach tugmani bosing, kuryerlarga yuboriladi.`, reply_markup: { inline_keyboard: [[{ text: 'Tayyor — kuryerlarga yuborish', url }]] } });
    }
  } catch (e) { /* jadval hali tayyor emas */ }
}
setTimeout(() => { setInterval(autoApprove, 2000).unref(); setInterval(groupButtons, 3000).unref(); setInterval(groupNew, 2500).unref(); }, 15000).unref();

module.exports = { newToken, makeLimiter, SEC_HEADERS };
