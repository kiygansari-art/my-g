/* payments.js — Click (Shop API) va Payme (Merchant API) integratsiyasi.
 * server.js uni require('./payments')({...}) qiladi. Kalitlar faqat Railway Variables'da (.env.example ga qarang).
 *   Click : POST /api/pay/click   (Prepare va Complete bitta manzil)
 *   Payme : POST /api/pay/payme   (JSON-RPC, account maydoni: order_id)
 * Faqat so'm (CURRENCY=UZS) bilan ishlaydi. */
const crypto = require('crypto');

module.exports = function payments({ q, send, tg, orderText, env: E, isAdmin, CUR }) {
  const md5 = s => crypto.createHash('md5').update(s).digest('hex');
  const safeEq = (a, b) => { const h = s => crypto.createHash('sha256').update(String(s)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
  const raw = req => new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > 2e4) { req.destroy(); no(new Error('big')); } }); req.on('end', () => ok(b)); req.on('error', no); });
  const paymeKey = () => E.PAYME_TEST === '1' ? E.PAYME_TEST_KEY : E.PAYME_KEY;
  const enabled = () => CUR === 'UZS'
    ? { click: !!(E.CLICK_SERVICE_ID && E.CLICK_MERCHANT_ID && E.CLICK_SECRET_KEY), payme: !!(E.PAYME_MERCHANT_ID && paymeKey()) }
    : { click: false, payme: false };
  const appUrl = () => String(E.PUBLIC_URL || (E.RAILWAY_PUBLIC_DOMAIN ? 'https://' + E.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/+$/, '');

  /* mijozni to'lov sahifasiga olib boradigan havola (to'langan/rad etilgan buyurtmada bo'sh) */
  function url(o) {
    if (!o || o.pay_status === 'paid' || o.pay_status === 'refunded' || o.status === 'rejected') return '';
    const en = enabled(), ret = appUrl() ? appUrl() + '/#orders' : '';
    if (o.payment === 'click' && en.click)
      return `https://my.click.uz/services/pay?service_id=${encodeURIComponent(E.CLICK_SERVICE_ID)}&merchant_id=${encodeURIComponent(E.CLICK_MERCHANT_ID)}&amount=${(+o.total).toFixed(2)}&transaction_param=${encodeURIComponent(o.id)}` + (ret ? '&return_url=' + encodeURIComponent(ret) : '');
    if (o.payment === 'payme' && en.payme) {
      const par = `m=${E.PAYME_MERCHANT_ID};ac.order_id=${o.id};a=${Math.round(o.total * 100)};l=uz` + (ret ? ';c=' + ret : '');
      return (E.PAYME_TEST === '1' ? 'https://checkout.test.paycom.uz/' : 'https://checkout.paycom.uz/') + Buffer.from(par).toString('base64');
    }
    return '';
  }

  async function markPaid(id, prov) {
    const r = await q(`UPDATE orders SET pay_status='paid',paid_at=$1,pay_provider=$2 WHERE id=$3 AND COALESCE(pay_status,'')<>'paid' RETURNING *`, [Date.now(), prov, id]);
    if (!r.rowCount) return false;
    const o = r.rows[0];
    tg('sendMessage', { chat_id: E.ADMIN_CHAT_ID, text: `💳 To‘landi (${prov})\n🆕 ` + orderText(o), parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '✅ Tasdiqlash', callback_data: 'ok:' + o.id }, { text: '❌ Rad etish', callback_data: 'no:' + o.id }]] } });
    return true;
  }

  /* ================= CLICK ================= */
  async function clickApi(req, res) {
    let b; const t = await raw(req);
    try { b = t.trim().startsWith('{') ? JSON.parse(t) : Object.fromEntries(new URLSearchParams(t)); } catch { return send(res, { error: -8, error_note: 'Error in request from click' }); }
    const g = k => String(b[k] ?? ''), act = g('action');
    const base = { click_trans_id: b.click_trans_id, merchant_trans_id: b.merchant_trans_id };
    const fail = (error, error_note) => send(res, { ...base, error, error_note });
    if (!enabled().click) return fail(-8, 'Click is not configured');
    if (!['0', '1'].includes(act)) return fail(-3, 'Action not found');
    const sign = md5(g('click_trans_id') + g('service_id') + E.CLICK_SECRET_KEY + g('merchant_trans_id') + (act === '1' ? g('merchant_prepare_id') : '') + g('amount') + act + g('sign_time'));
    if (g('service_id') !== String(E.CLICK_SERVICE_ID) || !safeEq(sign, g('sign_string').toLowerCase())) return fail(-1, 'SIGN CHECK FAILED!');
    const o = (await q('SELECT * FROM orders WHERE id=$1', [g('merchant_trans_id')])).rows[0];
    if (!o || o.payment !== 'click') return fail(-5, 'User does not exist');
    if (Math.abs(+g('amount') - +o.total) > 0.01) return fail(-2, 'Incorrect parameter amount');
    if (act === '0') {
      if (o.pay_status === 'paid') return fail(-4, 'Already paid');
      if (o.status === 'rejected') return fail(-9, 'Transaction cancelled');
      let tx = (await q(`SELECT * FROM pay_tx WHERE provider='click' AND ext_id=$1`, [g('click_trans_id')])).rows[0];
      if (!tx) tx = (await q(`INSERT INTO pay_tx(provider,ext_id,order_id,amount,state,ext_time,created_at) VALUES('click',$1,$2,$3,1,$4,$5) ON CONFLICT (provider,ext_id) DO UPDATE SET ext_id=EXCLUDED.ext_id RETURNING *`, [g('click_trans_id'), o.id, o.total, Date.now(), Date.now()])).rows[0];
      if (tx.state === -1) return fail(-9, 'Transaction cancelled');
      return send(res, { ...base, merchant_prepare_id: tx.id, error: 0, error_note: 'Success' });
    }
    const tx = (await q(`SELECT * FROM pay_tx WHERE provider='click' AND id=$1 AND order_id=$2`, [parseInt(g('merchant_prepare_id'), 10) || 0, o.id])).rows[0];
    if (!tx) return fail(-6, 'Transaction does not exist');
    if (tx.state === 2) return fail(-4, 'Already paid');
    if (tx.state === -1) return fail(-9, 'Transaction cancelled');
    if (+g('error') < 0) { await q(`UPDATE pay_tx SET state=-1,cancelled_at=$1 WHERE id=$2 AND state=1`, [Date.now(), tx.id]); return fail(-9, 'Transaction cancelled'); }
    const up = await q(`UPDATE pay_tx SET state=2,performed_at=$1 WHERE id=$2 AND state=1`, [Date.now(), tx.id]);
    if (up.rowCount) await markPaid(o.id, 'Click');
    return send(res, { ...base, merchant_confirm_id: tx.id, error: 0, error_note: 'Success' });
  }

  /* ================= PAYME ================= */
  const TIMEOUT = 12 * 3600e3;
  const rpcErr = (res, id, code, msg, data) => send(res, { jsonrpc: '2.0', id, error: { code, message: { ru: msg, uz: msg, en: msg }, ...(data ? { data } : {}) } });
  const rpcOk = (res, id, result) => send(res, { jsonrpc: '2.0', id, result });
  async function checkOrder(pr) {
    const oid = pr.account && pr.account.order_id != null ? String(pr.account.order_id) : '';
    const o = oid && (await q('SELECT * FROM orders WHERE id=$1', [oid])).rows[0];
    if (!o || o.payment !== 'payme') return { err: [-31050, 'Order not found', 'order_id'] };
    if (+pr.amount !== Math.round(o.total * 100)) return { err: [-31001, 'Wrong amount'] };
    if (o.pay_status === 'paid' || o.status === 'rejected') return { err: [-31051, 'Order is unavailable', 'order_id'] };
    return { o };
  }
  const fmt = tx => ({ create_time: +tx.created_at, perform_time: +tx.performed_at || 0, cancel_time: +tx.cancelled_at || 0, transaction: String(tx.id), state: tx.state, reason: tx.reason ?? null });
  async function paymeApi(req, res) {
    let rq; try { rq = JSON.parse(await raw(req)); } catch { return rpcErr(res, null, -32700, 'Parse error'); }
    const id = rq.id ?? null, key = paymeKey();
    let ok = false;
    try { ok = !!key && safeEq(Buffer.from((req.headers.authorization || '').replace(/^Basic\s+/i, ''), 'base64').toString(), 'Paycom:' + key); } catch {}
    if (!ok) return rpcErr(res, id, -32504, 'Insufficient privilege to perform this method');
    const pr = rq.params || {}, now = Date.now(), find = async () => (await q(`SELECT * FROM pay_tx WHERE provider='payme' AND ext_id=$1`, [String(pr.id || '')])).rows[0];
    switch (rq.method) {
      case 'CheckPerformTransaction': {
        const c = await checkOrder(pr); if (c.err) return rpcErr(res, id, ...c.err);
        return rpcOk(res, id, { allow: true });
      }
      case 'CreateTransaction': {
        let tx = await find();
        if (tx) {
          if (tx.state !== 1) return rpcErr(res, id, -31008, 'Unable to perform this operation');
          if (now - tx.created_at > TIMEOUT) { await q(`UPDATE pay_tx SET state=-1,cancelled_at=$1,reason=4 WHERE id=$2`, [now, tx.id]); return rpcErr(res, id, -31008, 'Transaction timed out'); }
          return rpcOk(res, id, { create_time: +tx.created_at, transaction: String(tx.id), state: 1 });
        }
        const c = await checkOrder(pr); if (c.err) return rpcErr(res, id, ...c.err);
        if ((await q(`SELECT 1 FROM pay_tx WHERE provider='payme' AND order_id=$1 AND state=1`, [c.o.id])).rowCount) return rpcErr(res, id, -31099, 'Order has another active transaction', 'order_id');
        tx = (await q(`INSERT INTO pay_tx(provider,ext_id,order_id,amount,state,ext_time,created_at) VALUES('payme',$1,$2,$3,1,$4,$5) ON CONFLICT (provider,ext_id) DO UPDATE SET ext_id=EXCLUDED.ext_id RETURNING *`, [String(pr.id), c.o.id, c.o.total, +pr.time || now, now])).rows[0];
        return rpcOk(res, id, { create_time: +tx.created_at, transaction: String(tx.id), state: tx.state });
      }
      case 'PerformTransaction': {
        const tx = await find(); if (!tx) return rpcErr(res, id, -31003, 'Transaction not found');
        if (tx.state === 2) return rpcOk(res, id, { transaction: String(tx.id), perform_time: +tx.performed_at, state: 2 });
        if (tx.state !== 1) return rpcErr(res, id, -31008, 'Unable to perform this operation');
        if (now - tx.created_at > TIMEOUT) { await q(`UPDATE pay_tx SET state=-1,cancelled_at=$1,reason=4 WHERE id=$2`, [now, tx.id]); return rpcErr(res, id, -31008, 'Transaction timed out'); }
        const up = await q(`UPDATE pay_tx SET state=2,performed_at=$1 WHERE id=$2 AND state=1`, [now, tx.id]);
        if (up.rowCount) await markPaid(tx.order_id, 'Payme');
        return rpcOk(res, id, { transaction: String(tx.id), perform_time: now, state: 2 });
      }
      case 'CancelTransaction': {
        const tx = await find(); if (!tx) return rpcErr(res, id, -31003, 'Transaction not found');
        if (tx.state === -1 || tx.state === -2) return rpcOk(res, id, { transaction: String(tx.id), cancel_time: +tx.cancelled_at, state: tx.state });
        if (tx.state === 1) {
          await q(`UPDATE pay_tx SET state=-1,cancelled_at=$1,reason=$2 WHERE id=$3 AND state=1`, [now, +pr.reason || null, tx.id]);
          return rpcOk(res, id, { transaction: String(tx.id), cancel_time: now, state: -1 });
        }
        const o = (await q('SELECT stage,status FROM orders WHERE id=$1', [tx.order_id])).rows[0];
        if (o && ['delivering', 'arrived', 'delivered'].includes(o.stage)) return rpcErr(res, id, -31007, 'Order is already delivered. Unable to cancel transaction');
        await q(`UPDATE pay_tx SET state=-2,cancelled_at=$1,reason=$2 WHERE id=$3 AND state=2`, [now, +pr.reason || null, tx.id]);
        await q(`UPDATE orders SET pay_status='refunded',status=CASE WHEN status='pending' THEN 'rejected' ELSE status END WHERE id=$1`, [tx.order_id]);
        tg('sendMessage', { chat_id: E.ADMIN_CHAT_ID, text: `↩️ #${tx.order_id}: Payme to‘lovi qaytarildi (pul mijozga qaytadi). Buyurtma holatini tekshiring.` });
        return rpcOk(res, id, { transaction: String(tx.id), cancel_time: now, state: -2 });
      }
      case 'CheckTransaction': {
        const tx = await find(); if (!tx) return rpcErr(res, id, -31003, 'Transaction not found');
        return rpcOk(res, id, fmt(tx));
      }
      case 'GetStatement': {
        const rows = (await q(`SELECT * FROM pay_tx WHERE provider='payme' AND ext_time BETWEEN $1 AND $2 ORDER BY ext_time`, [+pr.from || 0, +pr.to || now])).rows;
        return rpcOk(res, id, { transactions: rows.map(t => ({ id: t.ext_id, time: +t.ext_time, amount: Math.round(t.amount * 100), account: { order_id: t.order_id }, ...fmt(t) })) });
      }
      default: return rpcErr(res, id, -32601, 'Method not found');
    }
  }

  /* server.js dan chaqiriladi: true qaytarsa so'rov shu yerda hal qilingan */
  async function handle(req, res, u, p, M) {
    try {
      if (p === '/api/pay/click' && M === 'POST') { await clickApi(req, res); return true; }
      if (p === '/api/pay/payme' && M === 'POST') { await paymeApi(req, res); return true; }
      if (p === '/api/admin/payments' && M === 'GET') {
        if (!isAdmin(req)) { send(res, { error: 'unauthorized' }, 401); return true; }
        send(res, (await q(`SELECT t.id,t.provider,t.order_id,t.amount,t.state,t.created_at,t.performed_at,o.status,o.pay_status FROM pay_tx t LEFT JOIN orders o ON o.id=t.order_id ORDER BY t.id DESC LIMIT 100`)).rows);
        return true;
      }
    } catch (e) {
      console.error('pay error', e.message);
      if (p === '/api/pay/payme') rpcErr(res, null, -32400, 'System error'); else send(res, { error: -7, error_note: 'Failed to update user' });
      return true;
    }
    return false;
  }
  return { handle, enabled, url, markPaid };
};
