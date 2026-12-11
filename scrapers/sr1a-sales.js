// Recent home sales from the state's SR1A files (NJ Division of Taxation,
// https://www.nj.gov/treasury/taxation/lpt/statdata.shtml). Every deed that
// county tax boards record, with the state's own usable / non-usable flag,
// living space (sq ft) and year built. They run months ahead of the parcel
// layer's sale fields, which stopped at the end of 2024.
//
// Kept: residential (class 2), usable, $25k+ sales in the counties we cover,
// saved to one JSON file and refreshed monthly.
const fs = require('fs').promises;
const zlib = require('zlib');

const PAGE_URL = 'https://www.nj.gov/treasury/taxation/lpt/statdata.shtml';
const FILE_BASE = 'https://www.nj.gov/treasury/taxation/lpt/';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const RETRY_MS = 24 * 60 * 60 * 1000;
const COUNTY_CODES = ['03', '04'];   // Burlington, Camden
const MIN_PRICE = 25000;

// Smallest zip reader that handles these files: read the central directory,
// inflate the first entry.
function unzipFirst(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a zip file');
  const cd = buf.readUInt32LE(eocd + 16);
  if (buf.readUInt32LE(cd) !== 0x02014b50) throw new Error('Bad zip directory');
  const method = buf.readUInt16LE(cd + 10), size = buf.readUInt32LE(cd + 20), local = buf.readUInt32LE(cd + 42);
  const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
  const data = buf.subarray(start, start + size);
  if (method === 0) return data;
  if (method === 8) return zlib.inflateRawSync(data);
  throw new Error('Unsupported zip compression ' + method);
}

// Block / lot keys that match the parcel layer: "00049" + "05" -> "49.05", "240" -> "240".
function parcelKey(v) {
  const s = String(v || '').trim().toUpperCase();
  const m = s.match(/^0*(\d+)(?:\.(\w+))?$/);
  if (!m) return s;
  const dec = m[2] && !/^0+$/.test(m[2]) ? '.' + m[2] : '';
  return (m[1] || '0') + dec;
}
function sr1aParcel(num, suffix) {
  const n = String(+num || 0), s = String(suffix || '').trim();
  if (!s || /^0+$/.test(s)) return n;
  return parcelKey(n + '.' + (/^\d+$/.test(s) ? s.padStart(2, '0') : s));
}
const salesKey = (mun, block, lot) => `${mun}|${parcelKey(block)}|${parcelKey(lot)}`;

function parseFile(text, keep, latestOk = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10)) {
  const f = (l, a, b) => l.slice(a - 1, b).trim();
  for (const l of text.split(/\r?\n/)) {
    if (l.length < 600) continue;
    const county = f(l, 1, 2);
    if (!COUNTY_CODES.includes(county) || f(l, 627, 629) !== '2' || f(l, 34, 34) !== 'U') continue;
    if (f(l, 370, 378)) continue;                       // sold with other lots: price isn't for this one
    const dd = f(l, 339, 344);
    if (!/^\d{6}$/.test(dd)) continue;
    const price = +f(l, 47, 55) || +f(l, 38, 46);
    if (!price || price < MIN_PRICE) continue;
    // Typos like "300629" read as 2030: a deed can't be dated after the file.
    if (`20${dd.slice(0, 2)}-${dd.slice(2, 4)}-${dd.slice(4, 6)}` > latestOk) continue;
    const r = {
      mun: county + f(l, 3, 4), block: sr1aParcel(f(l, 351, 355), f(l, 356, 359)), lot: sr1aParcel(f(l, 360, 364), f(l, 365, 368)),
      address: f(l, 298, 322), date: `20${dd.slice(0, 2)}-${dd.slice(2, 4)}-${dd.slice(4, 6)}`,
      price, assessed: +f(l, 74, 82) || null, yearBuilt: +f(l, 653, 656) || null, sqft: +f(l, 657, 663) || null
    };
    keep.set([r.mun, r.block, r.lot, r.date, r.price].join('|'), r);
  }
}

async function download(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (property research)' } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

// The two newest yearly files plus the year-to-date one.
async function fetchSales() {
  const page = (await download(PAGE_URL)).toString('utf8');
  const links = [...new Set(page.match(/statdata\/(?:Sales|YTDSR1A)\d{4}\.zip/gi) || [])];
  const yearly = links.filter(l => /Sales\d{4}/i.test(l)).sort().slice(-2);
  const ytd = links.filter(l => /YTDSR1A/i.test(l)).sort().slice(-1);
  const files = [...yearly, ...ytd];
  if (!files.length) throw new Error('No SR1A files listed on the state page');
  const keep = new Map();
  for (const file of files) parseFile(unzipFirst(await download(FILE_BASE + file)).toString('latin1'), keep);
  const sales = [...keep.values()];
  return { fetchedAt: Date.now(), files, newest: sales.reduce((m, s) => s.date > m ? s.date : m, ''), sales };
}

let memo = null, loading = null, lastFail = 0, lastError = null;
function indexed(data) {
  const byParcel = new Map();
  for (const s of data.sales) {
    const k = salesKey(s.mun, s.block, s.lot);
    if (!byParcel.has(k)) byParcel.set(k, []);
    byParcel.get(k).push(s);
  }
  return { ...data, byParcel };
}
// Loaded sales, refreshed monthly; null when they can't be had (callers fall back).
async function loadSales(cacheFile) {
  if (memo && Date.now() - memo.fetchedAt < MAX_AGE_MS) return memo;
  if (loading) return loading;
  loading = (async () => {
    let cached = null;
    try { cached = JSON.parse(await fs.readFile(cacheFile, 'utf8')); } catch (e) { /* none yet */ }
    if (cached && Date.now() - cached.fetchedAt < MAX_AGE_MS) return (memo = indexed(cached));
    if (Date.now() - lastFail < RETRY_MS) return cached ? (memo = indexed(cached)) : null;
    try {
      const fresh = await fetchSales();
      if (fresh.sales.length < 1000) throw new Error(`only ${fresh.sales.length} sales in the files; the format may have changed`);
      lastError = null; lastFail = 0;
      await fs.writeFile(cacheFile, JSON.stringify(fresh));
      return (memo = indexed(fresh));
    } catch (e) {
      lastFail = Date.now(); lastError = e.message;
      console.warn('SR1A sales download failed:', e.message);
      return cached ? (memo = indexed(cached)) : null;
    }
  })().finally(() => { loading = null; });
  return loading;
}

// For the page warning: when the data was saved and the last download error.
function salesStatus() {
  return { fetchedAt: memo ? memo.fetchedAt : null, newest: memo ? memo.newest : null, error: lastError, errorAt: lastError ? lastFail : null };
}

module.exports = { loadSales, salesKey, parcelKey, unzipFirst, salesStatus };
