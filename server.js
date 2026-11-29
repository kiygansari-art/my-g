/* NANO BURGER backend — Node.js + PostgreSQL (Railway)
 * Env: DATABASE_URL, BOT_TOKEN, ADMIN_PASSWORD, WEBHOOK_SECRET, ADMIN_CHAT_ID, GROUP_CHAT_ID
 * Railway sets PORT and RAILWAY_PUBLIC_DOMAIN automatically. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { Pool, types } = require('pg');
types.setTypeParser(20, Number);                       // BIGINT -> number
const env = process.env, CUR = '$', PORT = env.PORT || 3000;
const pool = new Pool({ connectionString: env.DATABASE_URL, ssl: env.DATABASE_URL && !/localhost|\.internal/.test(env.DATABASE_URL) ? { rejectUnauthorized: false } : false });
const q = (s, p = []) => pool.query(s, p);
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

async function init() {
  await q(`CREATE TABLE IF NOT EXISTS products(id SERIAL PRIMARY KEY,name TEXT NOT NULL,category TEXT NOT NULL,price DOUBLE PRECISION NOT NULL,description TEXT DEFAULT '',tag TEXT DEFAULT '',image TEXT DEFAULT '',rating DOUBLE PRECISION,reviews INTEGER,offer INTEGER DEFAULT 0,large_add DOUBLE PRECISION DEFAULT 0,xl_add DOUBLE PRECISION DEFAULT 0,cheese_add DOUBLE PRECISION DEFAULT 0,patty_add DOUBLE PRECISION DEFAULT 0,bacon_add DOUBLE PRECISION DEFAULT 0,active INTEGER DEFAULT 1)`);
  await q(`CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY,name TEXT,phone TEXT,address TEXT,note TEXT,items TEXT,total DOUBLE PRECISION,status TEXT DEFAULT 'pending',created_at BIGINT,decided_at BIGINT)`);
  await q(`CREATE TABLE IF NOT EXISTS subscribers(chat_id BIGINT PRIMARY KEY,name TEXT,created_at BIGINT,blocked INTEGER DEFAULT 0)`);
  if (!(await q('SELECT COUNT(*) n FROM products')).rows[0].n) {
    await q(`INSERT INTO products(name,category,price) VALUES('Cheese Burger','Burger',5.49)`);
    await q(`INSERT INTO products(name,category,price,description,tag,rating,reviews) VALUES('Spicy Chicken Burger','Burger',6.49,'Crispy spicy chicken patty with fresh lettuce, tomato, onion and our special sauce.','Spicy',4.8,120)`);
  }
}

/* ---- auth ---- */
const hmac = m => crypto.createHmac('sha256', (env.ADMIN_PASSWORD || '') + '|nano').update(m).digest('hex');
const same = (a, b) => { const h = s => crypto.createHash('sha256').update(String(s)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
const makeToken = () => { const e = Date.now() + 12 * 3600e3; return e + '.' + hmac(String(e)); };
const isAdmin = req => { const [e, s] = (req.headers.authorization || '').replace('Bearer ', '').split('.'); return !!(e && s && +e > Date.now() && same(s, hmac(e))); };

/* ---- telegram ---- */
const tg = (method, body) => fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json()).catch(() => ({}));
function orderText(o) {
  const items = JSON.parse(o.items).map(i => `• ${esc(i.name)} (${i.size}${i.cheese ? ', cheese' : ''}${i.patty ? ', extra patty' : ''}${i.bacon ? ', bacon' : ''}) × ${i.qty} = ${CUR}${(i.unit * i.qty).toFixed(2)}`).join('\n');
  return `<b>Order #${o.id}</b>\n${items}\n\n<b>Total: ${CUR}${(+o.total).toFixed(2)}</b>\n👤 ${esc(o.name)}\n📞 ${esc(o.phone)}\n📍 ${esc(o.address)}${o.note ? `\n💬 ${esc(o.note)}` : ''}`;
}
async function decide(id, status) {
  const r = await q(`UPDATE orders SET status=$1,decided_at=$2 WHERE id=$3 AND status='pending'`, [status, Date.now(), id]);
  if (!r.rowCount) return false;                         // already decided -> never send twice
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
const WELCOME = 'Yumshoq bulochka, sershira kotlet va erigan pishloq. Bir tishlam, va to‘xtash qiyin.' + '\n\n' + 'Menyuni oching va sevimli burgeringizni tanlang.';
const WELCOME_PHOTO = 'https://images.unsplash.com/photo-1542574271-7f3b92e6c821?fm=jpg&q=80&w=1280&auto=format&fit=crop';  // Unsplash License (free to use)
const unit = (p, i) => p.price + (i.size === 'Large' ? p.large_add : i.size === 'X Large' ? p.xl_add : 0) + (i.cheese ? p.cheese_add : 0) + (i.patty ? p.patty_add : 0) + (i.bacon ? p.bacon_add : 0);

/* ---- http ---- */
const readBody = req => new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > 2e5) { req.destroy(); no(new Error('big')); } }); req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(e); } }); });
const send = (res, d, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
const HTML = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')].find(f => fs.existsSync(f));

async function api(req, res, u) {
  const p = u.pathname, M = req.method;
  if (p === '/api/menu') return send(res, { products: (await q('SELECT * FROM products WHERE active=1 ORDER BY id')).rows, currency: CUR });
  if (p === '/api/order' && M === 'POST') {
    const b = await readBody(req);
    const name = String(b.name || '').trim().slice(0, 80), phone = String(b.phone || '').trim().slice(0, 30), address = String(b.address || '').trim().slice(0, 300);
    if (!name || phone.replace(/\D/g, '').length < 7 || !address || !Array.isArray(b.items) || !b.items.length || b.items.length > 40) return send(res, { error: 'invalid' }, 400);
    const map = Object.fromEntries((await q('SELECT * FROM products WHERE active=1')).rows.map(x => [x.id, x]));
    const items = []; let total = 0;
    for (const i of b.items) {
      const pr = map[i.pid], qty = Math.floor(+i.qty);
      if (!pr || !(qty > 0 && qty <= 50)) return send(res, { error: 'invalid item' }, 400);
      const it = { pid: pr.id, name: pr.name, size: ['Regular', 'Large', 'X Large'].includes(i.size) ? i.size : 'Regular', cheese: !!i.cheese, patty: !!i.patty, bacon: !!i.bacon, qty };
      it.unit = unit(pr, it); total += it.unit * qty; items.push(it);
    }
    const o = { id: crypto.randomUUID().slice(0, 8).toUpperCase(), name, phone, address, note: String(b.note || '').slice(0, 300), items: JSON.stringify(items), total, created_at: Date.now() };
    await q('INSERT INTO orders(id,name,phone,address,note,items,total,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [o.id, o.name, o.phone, o.address, o.note, o.items, o.total, o.created_at]);
    await tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: '🆕 ' + orderText(o), parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '✅ Tasdiqlash', callback_data: 'ok:' + o.id }, { text: '❌ Rad etish', callback_data: 'no:' + o.id }]] } });
    return send(res, { id: o.id, total });
  }
  if (p === '/api/order' && M === 'GET') {
    const ids = (u.searchParams.get('id') || '').split(',').slice(0, 30);
    return send(res, (await q('SELECT id,status,total,created_at,items FROM orders WHERE id = ANY($1)', [ids])).rows);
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
    if (act !== 'ok' && act !== 'no') return send(res, { ok: true });
    const done = await decide(id, act === 'ok' ? 'approved' : 'rejected');
    await tg('answerCallbackQuery', { callback_query_id: cb.id, text: done ? 'Saqlandi' : 'Allaqachon hal qilingan' });
    if (done) await tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [[{ text: act === 'ok' ? '✅ Tasdiqlandi' : '❌ Rad etildi', callback_data: 'x' }]] } });
    return send(res, { ok: true });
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
  const dom = env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN && 'https://' + env.RAILWAY_PUBLIC_DOMAIN);
  if (env.BOT_TOKEN && env.WEBHOOK_SECRET && dom) console.log('setWebhook:', JSON.stringify(await tg('setWebhook', { url: `${dom}/api/tg/${env.WEBHOOK_SECRET}` })));
});
