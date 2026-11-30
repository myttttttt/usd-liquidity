#!/usr/bin/env node
// 由 FRED 官方 CSV 及美國財政部每日報表 API（兩者均免 API key）抓數，寫入 site/data/liquidity.json。
// 單一序列抓取失敗時沿用上一版數據並標示「未更新」，不會令整頁消失；
// 結構或數值不合理則以非零狀態結束，GitHub Actions 會標示失敗並通知。
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { SERIES, parseFredCsv, parseTreasuryTga, buildDataset, validate } from "./lib.mjs";
import { fetchTreasuryYields, pendingTreasuryYields } from "./treasury-yields.mjs";

const START = "2018-01-01";
const OUT = new URL("../site/data/liquidity.json", import.meta.url);
const RAW_CACHE = new URL("../data/raw.json", import.meta.url); // 只供後備，不公開部署
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchSeries(id) {
  const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${START}`;
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "usd-liquidity-dashboard (+https://github.com/myttttttt/usd-liquidity)" },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rows = parseFredCsv(await res.text(), id);
      if (rows.length === 0) throw new Error("沒有數據");
      return rows;
    } catch (e) {
      lastErr = e;
      await sleep(2000 * attempt);
    }
  }
  throw new Error(`${id}: ${lastErr?.message}`);
}

// 美國財政部每日報表（免 API key）。一頁上限 10,000 行，逐頁讀取。
async function fetchTreasuryTga() {
  const base = "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/dts/operating_cash_balance";
  const rows = [];
  for (let page = 1; page <= 20; page++) {
    const url = `${base}?filter=record_date:gte:${START}&fields=record_date,account_type,open_today_bal,close_today_bal&sort=record_date&page%5Bsize%5D=10000&page%5Bnumber%5D=${page}`;
    let json, lastErr;
    for (let attempt = 1; attempt <= 3 && !json; attempt++) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        json = await res.json();
      } catch (e) {
        lastErr = e;
        await sleep(2000 * attempt);
      }
    }
    if (!json) throw new Error(`TGA_DTS: ${lastErr?.message}`);
    rows.push(...json.data);
    if (page >= (json.meta?.["total-pages"] ?? 1)) break;
  }
  const tga = parseTreasuryTga(rows);
  if (tga.length === 0) throw new Error("TGA_DTS: 沒有數據");
  return tga;
}

// Binance 公開市場數據域名（data-api.binance.vision，免 key、不封雲端 IP）的日線收市。
// 日期取該根日線的 UTC 開始日，收市價即該日 UTC 23:59:59 的價格。
async function fetchBinanceDaily(symbol, start = "2019-01-01") {
  const out = [];
  let from = Date.parse(start + "T00:00:00Z");
  for (let i = 0; i < 20; i++) {
    const url = `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=1d&startTime=${from}&limit=1000`;
    let rows, lastErr;
    for (let attempt = 1; attempt <= 3 && !rows; attempt++) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        rows = await res.json();
      } catch (e) {
        lastErr = e;
        await sleep(2000 * attempt);
      }
    }
    if (!rows) throw new Error(`${symbol}: ${lastErr?.message}`);
    for (const k of rows) out.push([new Date(k[0]).toISOString().slice(0, 10), Number(k[4])]);
    if (rows.length < 1000) break;
    from = rows.at(-1)[0] + 864e5;
  }
  // 最後一根日線未收市，不計
  const today = new Date().toISOString().slice(0, 10);
  const done = out.filter(([d]) => d < today);
  if (done.length === 0) throw new Error(`${symbol}: 沒有數據`);
  return done;
}

async function readJson(url) {
  try {
    return JSON.parse(await readFile(url, "utf8"));
  } catch {
    return null;
  }
}

const previous = await readJson(RAW_CACHE);
const raw = {};
const stale = [];
for (const id of [...Object.keys(SERIES), "TGA_DTS", "PAXG"]) {
  try {
    raw[id] = id === "TGA_DTS" ? await fetchTreasuryTga() : id === "PAXG" ? await fetchBinanceDaily("PAXGUSDT") : await fetchSeries(id);
  } catch (e) {
    if (previous?.[id]?.length) {
      raw[id] = previous[id];
      stale.push(id);
      console.warn(`⚠️ ${e.message}，沿用上一版數據`);
    } else {
      console.error(`❌ ${e.message}，亦沒有上一版數據可用`);
      process.exit(1);
    }
  }
}

// Treasury can publish the constant-maturity curve before it reaches FRED's H.15 series.
const asOf = new Date().toISOString().slice(0, 10);
const fredThrough = [raw.DGS10.at(-1)[0], raw.DGS30.at(-1)[0]].sort()[0];
const months = new Set([fredThrough, asOf].map(date => date.slice(0, 7).replace('-', '')));
const fresh = [];
for (const month of months) {
  try {
    fresh.push(...await fetchTreasuryYields(month));
  } catch (error) {
    console.warn(`⚠️ Treasury par yields ${month}: ${error.message}；保留 FRED 及已核實的財政部數據`);
  }
}
const supplement = pendingTreasuryYields(fredThrough, asOf, previous?.TREASURY_PAR ?? [], fresh);
if (supplement.length) raw.TREASURY_PAR = supplement;

const data = buildDataset(raw);
data.meta.stale = stale;
const errs = validate(data);
if (errs.length) {
  console.error("❌ 數據檢查失敗：\n" + errs.join("\n"));
  process.exit(1);
}

await mkdir(new URL("../site/data/", import.meta.url), { recursive: true });
await mkdir(new URL("../data/", import.meta.url), { recursive: true });
await writeFile(RAW_CACHE, JSON.stringify(raw));
await writeFile(OUT, JSON.stringify(data));

const s = data.summary;
console.log(`✅ ${s.headline.title}`);
console.log(
  `準備金 ${s.reserves.value}（${s.reserves.date}）｜TGA ${s.tga.value}（${s.tga.date}）｜ON RRP ${s.onrrp.value}（${s.onrrp.date}）｜` +
    `淨流動性 ${s.netliq.value}（${s.netliq.date}）｜SOFR−IORB ${s.rates.spread_bp}bp（${s.rates.date}）｜10Y ${s.yields.y10}% 30Y ${s.yields.y30}%`,
);
if (stale.length) console.log(`未更新序列：${stale.join(", ")}`);
