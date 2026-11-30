/* NANO BURGER backend — Node.js + PostgreSQL (Railway)
 * Env: DATABASE_URL, BOT_TOKEN, ADMIN_PASSWORD, WEBHOOK_SECRET, ADMIN_CHAT_ID, GROUP_CHAT_ID
 * Railway sets PORT and RAILWAY_PUBLIC_DOMAIN automatically. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { Pool, types } = require('pg');
types.setTypeParser(20, Number);                       // BIGINT -> number
const env = process.env, CUR = env.CURRENCY || 'UZS', PORT = env.PORT || 3000;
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
  await q(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee DOUBLE PRECISION DEFAULT 0, ADD COLUMN IF NOT EXISTS discount DOUBLE PRECISION DEFAULT 0, ADD COLUMN IF NOT EXISTS promo TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS payment TEXT DEFAULT 'cash', ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS stage TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS stage_at BIGINT, ADD COLUMN IF NOT EXISTS eta TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS courier TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS courier_phone TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS tg_id BIGINT`);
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
  const items = JSON.parse(o.items).map(i => `• ${esc(i.name)} × ${i.qty} = ${fm(i.unit * i.qty)}`).join('\n');
  return `<b>Order #${o.id}</b>\n${items}\n\n<b>Total: ${fm(+o.total)}</b>\n👤 ${esc(o.name)}\n📞 ${esc(o.phone)}\n📍 ${esc(o.address)}${o.lat ? `\n🗺 https://maps.google.com/?q=${o.lat},${o.lng}` : ''}\n💳 ${o.payment === 'card' ? 'Karta' : 'Naqd'}${+o.delivery_fee ? `\n🚚 ${fm(+o.delivery_fee)}` : ''}${+o.discount ? `\n🏷 -${fm(+o.discount)} (${esc(o.promo)})` : ''}${o.note ? `\n💬 ${esc(o.note)}` : ''}`;
}
async function decide(id, status) {
  const r = await q(`UPDATE orders SET status=$1,decided_at=$2,stage=CASE WHEN $1::text='approved' THEN 'confirmed' ELSE '' END,stage_at=$2 WHERE id=$3 AND status='pending'`, [status, Date.now(), id]);
  if (!r.rowCount) return false;                         // already decided -> never send twice
  if (status === 'approved') {
    const o = (await q('SELECT * FROM orders WHERE id=$1', [id])).rows[0];
    const g = await tg('sendMessage', { chat_id: env.GROUP_CHAT_ID, text: '✅ ' + orderText(o), parse_mode: 'HTML' });
    if (!g.ok) {
      console.error('group send failed', JSON.stringify(g));
      await tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: `⚠️ #${id} guruhga yuborilmadi: ${g.description || 'noma‘lum xato'}\nGROUP_CHAT_ID: ${env.GROUP_CHAT_ID}` });
    }
  }
  notify(id, status === 'approved' ? `✅ Buyurtma #${id} tasdiqlandi. Tez orada tayyorlaymiz!` : `❌ Buyurtma #${id} rad etildi. Savollar bo‘lsa biz bilan bog‘laning.`).catch(() => {});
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
const SET_KEYS = ['name', 'address', 'phone', 'hours', 'lat', 'lng', 'fee', 'free_over', 'auto', 'closed', 'card', 'card_holder', 'tg'];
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

const fm = n => CUR === '$' ? '$' + (+n).toFixed(2) : Math.round(n).toLocaleString('ru-RU') + ' ' + CUR;
/* Telegram initData tekshiruvi (imzo) */
const tgUser = req => { const raw = req.headers['x-tg-init']; if (!raw || !env.BOT_TOKEN) return null; try { const p = new URLSearchParams(raw), h = p.get('hash'); p.delete('hash'); const dcs = [...p.entries()].map(([k, v]) => k + '=' + v).sort().join('\n'); const key = crypto.createHmac('sha256', 'WebAppData').update(env.BOT_TOKEN).digest(); if (!h || !same(crypto.createHmac('sha256', key).update(dcs).digest('hex'), h)) return null; if (Date.now() / 1000 - +p.get('auth_date') > 7 * 86400) return null; return JSON.parse(p.get('user')); } catch { return null; } };
/* oddiy rate-limit (IP bo'yicha) */
const hits = new Map();
const limited = (req, key, max, ms) => { const k = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim() + key, now = Date.now(), a = (hits.get(k) || []).filter(t => now - t < ms); a.push(now); hits.set(k, a); if (hits.size > 5000) hits.clear(); return a.length > max; };
/* mijozga Telegramdan xabar */
const notify = async (id, text) => { const o = (await q('SELECT tg_id FROM orders WHERE id=$1', [id])).rows[0]; if (o && o.tg_id) await tg('sendMessage', { chat_id: o.tg_id, text }); };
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
    if (limited(req, 'p', 20, 600000)) return send(res, { error: 'rate' }, 429);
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
    if (limited(req, 'o', 8, 600000)) return send(res, { error: 'rate' }, 429);
    const tu = tgUser(req); if (env.REQUIRE_TG === '1' && !tu) return send(res, { error: 'telegram' }, 403);
    if ((await getSet()).closed === '1') return send(res, { error: 'closed' }, 403);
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
    await q('INSERT INTO orders(id,name,phone,address,note,items,total,created_at,delivery_fee,discount,promo,payment,lat,lng,tg_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)', [o.id, o.name, o.phone, o.address, o.note, o.items, o.total, o.created_at, o.delivery_fee, o.discount, o.promo, o.payment, o.lat, o.lng, tu ? tu.id : null]);
    await tg('sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: '🆕 ' + orderText(o), parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '✅ Tasdiqlash', callback_data: 'ok:' + o.id }, { text: '❌ Rad etish', callback_data: 'no:' + o.id }]] } });
    if (set.auto === '1') await decide(o.id, 'approved');   // avto-tasdiqlash
    return send(res, { id: o.id, total });
  }
  if (p === '/api/order' && M === 'GET') {
    const ids = (u.searchParams.get('id') || '').split(',').slice(0, 30);
    return send(res, (await q('SELECT id,status,stage,stage_at,eta,courier,courier_phone,total,delivery_fee,discount,created_at,items FROM orders WHERE id = ANY($1)', [ids])).rows);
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
    if (limited(req, 'l', 10, 600000)) return send(res, { error: 'rate' }, 429);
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
      if (r.rowCount) notify(String(b.id), { preparing: `👨‍🍳 #${b.id} tayyorlanmoqda`, delivering: `🚚 #${b.id} yo‘lda!${b.eta ? ' Taxminan ' + b.eta + ' daqiqa.' : ''}${b.courier ? ' Kuryer: ' + b.courier : ''}`, delivered: `🎉 #${b.id} yetkazildi. Yoqimli ishtaha! Ilovada baho qoldiring.` }[b.stage]).catch(() => {});
      return send(res, { changed: r.rowCount });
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
