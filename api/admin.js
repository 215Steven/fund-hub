/**
 * 名單管理：列表、匯出 CSV、刪除單筆。
 *
 * 用 ADMIN_KEY 環境變數保護（?key= 或 x-admin-key 標頭）。
 * 設有刪除是因為個資法下當事人可以要求刪除，你得有工具執行。
 */
const crypto = require('crypto');
const { normEmail } = require('./_auth');
const { whitelist, setWhitelist, planOf, readJson, writeJson, TRIAL_DAYS } = require('./_plan');
const { loadRecords, purge } = require('./_store');
const { sigOf, isOptedOut, setOptOut } = require('./unsub');

function ok(req) {
  const want = process.env.ADMIN_KEY;
  if (!want) return false;
  const got = (req.query && req.query.key) || req.headers['x-admin-key'] || '';
  const a = Buffer.from(String(got));
  const b = Buffer.from(String(want));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function csvCell(v) {
  const s = String(v === null || v === undefined ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

const keyOf = (email) => crypto.createHash('sha256').update(email).digest('hex').slice(0, 32);

function leadsOf(rec) {
  return Object.keys(rec).filter((p) => p.indexOf('leads/') === 0)
    .map((p) => Object.assign({}, rec[p], { _path: p }))
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!ok(req)) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.status(401).json({ error: 'unauthorized' });
  }
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return res.status(500).json({ error: 'blob not configured' });
  }

  const action = String((req.query && req.query.action) || 'list');

  try {
    // 調整某人的體驗期剩餘天數。改的是 firstAt，往前推算。
    // 用途：有人反映時間不夠想多試幾天，或是你要測提醒信。
    // 注意這會連帶清掉已寄提醒的紀錄，否則調完天數提醒不會再寄。
    if (action === 'trial') {
      const email = normEmail((req.query && req.query.email) || '');
      const left = Number((req.query && req.query.daysLeft));
      if (!email) return res.status(400).json({ error: 'email required' });
      if (!(left >= 0 && left <= 365)) return res.status(400).json({ error: 'daysLeft 0-365' });
      const path = 'user/' + crypto.createHash('sha256').update(email).digest('hex').slice(0, 32) + '.json';
      const u = (await readJson(path)) || { email: email };
      u.email = email;
      u.firstAt = new Date(Date.now() - (TRIAL_DAYS - left) * 86400000).toISOString();
      u.notified = [];
      await writeJson(path, u);
      const p = await planOf(email, u.firstAt);
      return res.status(200).json({ ok: true, email: email, firstAt: u.firstAt, plan: p });
    }

    // 幫人產生退訂連結，或直接代為退訂。
    // 有人寫信說「不要再寄給我」時，你得有辦法立刻處理。
    if (action === 'unsub') {
      const email = normEmail((req.query && req.query.email) || '');
      if (!email) return res.status(400).json({ error: 'email required' });
      const url = '/api/unsub?e=' + encodeURIComponent(email) + '&s=' + sigOf(email);
      if (String((req.query && req.query.now) || '') === '1') {
        await setOptOut(email, true);
        return res.status(200).json({ ok: true, email: email, out: true, url: url });
      }
      return res.status(200).json({ email: email, url: url, out: await isOptedOut(email) });
    }

    // 待確認的贊助回報
    if (action === 'orders') {
      const rec = await loadRecords();
      const orders = Object.keys(rec).filter((p) => p.indexOf('orders/') === 0)
        .map((p) => Object.assign({}, rec[p], { _path: p }));
      orders.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
      return res.status(200).json({ orders: orders });
    }

    // 確認或駁回一筆贊助。confirm 會順手加進白名單。
    if (action === 'order-set') {
      const email = normEmail((req.query && req.query.email) || '');
      const to = String((req.query && req.query.status) || '');
      if (!email) return res.status(400).json({ error: 'email required' });
      if (['confirmed', 'rejected', 'pending'].indexOf(to) < 0) {
        return res.status(400).json({ error: 'bad status' });
      }
      const key = crypto.createHash('sha256').update(email).digest('hex').slice(0, 32);
      const path = 'orders/' + key + '.json';
      const rec = await readJson(path);
      if (!rec) return res.status(404).json({ error: 'order not found' });
      rec.status = to;
      rec.handledAt = new Date().toISOString();
      await writeJson(path, rec);

      const wl = await whitelist(true);
      if (to === 'confirmed' && wl.indexOf(email) < 0) {
        await setWhitelist(wl.concat([email]));
      }
      return res.status(200).json({ ok: true, order: rec });
    }

    // 讀目前學員白名單
    // 原始 user/ blob 傾印，排查用
    if (action === 'users') {
      const rec = await loadRecords();
      const rows = Object.keys(rec).filter((p) => p.indexOf('user/') === 0)
        .map((p) => ({ path: p, data: rec[p] }));
      return res.status(200).json({ count: rows.length, rows: rows });
    }

    if (action === 'students') {
      return res.status(200).json({ emails: await whitelist(true), trialDays: TRIAL_DAYS });
    }

    // 整份覆寫白名單。前端把貼上的文字切好後送 JSON { emails: [...] }
    if (action === 'students-set') {
      let body = req.body;
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
      const arr = (body && Array.isArray(body.emails)) ? body.emails : [];
      if (arr.length > 5000) return res.status(400).json({ error: 'too many' });
      const saved = await setWhitelist(arr);
      return res.status(200).json({ emails: saved, count: saved.length });
    }

    if (action === 'delete') {
      // 兩邊都先正規化。名單列表顯示的是正規化後的 Email，
      // 這裡若用原字串比對，有 + 別名的那幾筆會刪不掉。
      const email = normEmail((req.query && req.query.email) || '');
      if (!email) return res.status(400).json({ error: 'email required' });
      const { del } = require('@vercel/blob');
      const rows = leadsOf(await loadRecords());
      const hit = rows.filter((r) => normEmail(r.email) === email);
      for (const h of hit) { try { await del(h._path); } catch (e) {} }
      // 自選清單與使用者檔案一併刪掉，不然體驗期起算時間會留著
      const key = crypto.createHash('sha256').update(email).digest('hex').slice(0, 32);
      try { await del('watch/' + key + '.json'); } catch (e) {}
      try { await del('user/' + key + '.json'); } catch (e) {}
      try { await del('orders/' + key + '.json'); } catch (e) {}
      // 後台用的副本也要清掉，不然個資還留著
      try { await purge(hit.map((h) => h._path).concat(['user/' + key + '.json', 'orders/' + key + '.json'])); } catch (e) {}
      // 也從學員白名單移除
      try {
        const wl = await whitelist(true);
        if (wl.indexOf(email) >= 0) await setWhitelist(wl.filter((x) => x !== email));
      } catch (e) {}
      return res.status(200).json({ deleted: hit.length });
    }

    const rec = await loadRecords();
    const rows = leadsOf(rec);

    if (action === 'csv') {
      const wl2 = await whitelist(true);
      const head = ['email', 'name', 'consent', 'via', 'plan', 'at', 'ref'];
      const lines = [head.join(',')];
      rows.forEach((r) => {
        const n = normEmail(r.email);
        lines.push([n, r.name, r.consent ? 'Y' : 'N', r.via || 'email',
          wl2.indexOf(n) >= 0 ? 'student' : 'trial', r.at, r.ref].map(csvCell).join(','));
      });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="leads.csv"');
      // BOM 讓 Excel 不會把中文變亂碼
      return res.status(200).send('\uFEFF' + lines.join('\n'));
    }

    // 同一個人可能有多筆（重複登入），依正規化後的 Email 併成一筆，
    // 時間取最早的那次——體驗期是從第一次算起。
    const byUser = {};
    rows.forEach((r) => {
      const n = normEmail(r.email);
      if (!byUser[n]) {
        byUser[n] = { email: n, name: r.name, consent: !!r.consent,
                      via: r.via || 'email', at: r.at, hits: 1 };
      } else {
        const u = byUser[n];
        u.hits++;
        if (r.consent) u.consent = true;
        if (r.name && !u.name) u.name = r.name;
        if (r.via === 'google') u.via = 'google';
        if (String(r.at || '') < String(u.at || '')) u.at = r.at;
      }
    });
    const users = Object.keys(byUser).map((k) => byUser[k]);

    const wl = await whitelist(true);
    await Promise.all(users.map(async (u) => {
      const prof = rec['user/' + keyOf(u.email) + '.json'];
      const first = (prof && prof.firstAt) || u.at;
      u.firstAt = first;
      const p = await planOf(u.email, first);
      const oo = rec['optout/' + keyOf(u.email) + '.json'];
      u.optout = !!(oo && oo.out);
      u.plan = p.plan; u.active = p.active;
      u.daysLeft = p.daysLeft; u.endsAt = p.endsAt;
    }));
    users.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.status(200).json({
      total: users.length,
      consented: users.filter((r) => r.consent).length,
      students: wl.length,
      trialDays: TRIAL_DAYS,
      rows: users
    });
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e) });
  }
};
