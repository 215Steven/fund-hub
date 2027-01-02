/**
 * 一次讀齊會員相關的小檔案（leads/ user/ orders/ optout/）。
 *
 * 每個會員有好幾個小檔，後台每開一次就全部重讀，2026-12-30 整理名單時
 * 四小時讀了兩千多次，直接把 Blob 免費額度吃掉四分之一。
 * 改成：先 list 一次拿到每個檔案的 etag，跟 meta/records.json 裡的副本比對，
 * 只重讀有變動的。平常開一次後台只要讀一次副本。
 *
 * 副本只是快取，真正的資料仍是各別檔案；副本壞了或不見會自動重建。
 * 內容含 Email，同樣放在 private store；刪除會員時要呼叫 purge。
 */
const { readJson, writeJson } = require('./_plan');

const CACHE = 'meta/records.json';
const WANT = /^(leads|user|orders|optout)\//;

async function listAll() {
  const { list } = require('@vercel/blob');
  const out = [];
  let cursor;
  do {
    const page = await list({ cursor: cursor, limit: 1000 });
    page.blobs.forEach((b) => { if (WANT.test(b.pathname)) out.push(b); });
    cursor = page.hasMore ? page.cursor : null;
  } while (cursor);
  return out;
}

function tagOf(b) { return String(b.etag || '') || (new Date(b.uploadedAt).getTime() + ':' + b.size); }

/** 回傳 { 路徑: 內容 }。任何一筆讀取失敗就丟例外，不回傳殘缺的名單。 */
async function loadRecords() {
  const blobs = await listAll();
  let cache = null;
  try { cache = await readJson(CACHE); } catch (e) {}
  const old = (cache && cache.v === 1 && cache.items) || {};
  const items = {}, todo = [];
  blobs.forEach((b) => {
    const hit = old[b.pathname], t = tagOf(b);
    if (hit && hit.t === t) items[b.pathname] = hit;
    else todo.push({ p: b.pathname, t: t });
  });
  for (let i = 0; i < todo.length; i += 20) {
    await Promise.all(todo.slice(i, i + 20).map(async (x) => {
      const j = await readJson(x.p);
      if (j) items[x.p] = { t: x.t, j: j };
    }));
  }
  const removed = Object.keys(old).some((p) => !items[p]);
  if (todo.length || removed) {
    try { await writeJson(CACHE, { v: 1, at: Date.now(), items: items }); } catch (e) {}
  }
  const map = {};
  Object.keys(items).forEach((p) => { map[p] = items[p].j; });
  return map;
}

/** 刪除會員後，把副本裡的個資也一起清掉。 */
async function purge(paths) {
  const cache = await readJson(CACHE);
  if (!cache || !cache.items) return;
  let hit = false;
  paths.forEach((p) => { if (cache.items[p]) { delete cache.items[p]; hit = true; } });
  if (hit) await writeJson(CACHE, cache);
}

module.exports = { loadRecords, purge };
