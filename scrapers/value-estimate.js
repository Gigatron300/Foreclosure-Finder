// Estimated market value from nearby sales ("assessment-ratio comps").
//
// New Jersey assesses every parcel, but towns assess at different fractions of
// market value and update rarely. Within one town, though, sale price ÷ assessed
// value is fairly steady. So:
//
//   1. Find the subject parcel in the statewide MOD-IV parcel layer.
//   2. Find nearby residential sales in the SAME town (towns assess differently).
//   3. Bring each sale price up to today with FHFA's house price index for the
//      Camden, NJ metro division (Camden, Burlington, Gloucester counties); the
//      parcel layer's sales trail by a year or more.
//   4. Estimate = subject's assessed value × median(adjusted price ÷ assessed).
//      The 25th-75th percentile of those ratios gives the range.
//
// Sources: NJGIN Parcels and MOD-IV Composite (public, no key) and FHFA's
// quarterly all-transactions HPI (public CSV).

const fs = require('fs').promises;
const { loadSales, salesKey, salesStatus } = require('./sr1a-sales');

const PARCELS_URL = 'https://services2.arcgis.com/XVOqAjTOJ5P6ngMu/arcgis/rest/services/Parcels_Composite_NJ_WM/FeatureServer/0/query';
const HPI_URL = 'https://www.fhfa.gov/hpi/download/quarterly_datasets/hpi_at_metro.csv';
const HPI_CBSA = '15804';                 // Camden, NJ (MSAD)
const HPI_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const COUNTY_PREFIX = { camden: '04', burlington: '03' };   // PCL_MUN starts with the county code

const RADII_M = [800, 1600, 3200];        // widen until there are enough sales
const MIN_COMPS = 12;                     // fewer than this and one odd sale swings the middle ratio
const MIN_PRICE = 25000;                  // below this it's a nominal / family transfer
const SALE_YEARS = 3;                     // look back this many deed years from the newest in the layer
const RECENT_MONTHS = 24;
const OWN_SALE_MAX_YEARS = 6;
const OWN_SALE_WEIGHT = 0.5;                 // state sales files: use sales this recent first
const FIELDS = 'PCL_MUN,MUN_NAME,PCLBLOCK,PCLLOT,PCLQCODE,PROP_LOC,PROP_CLASS,NET_VALUE,SALE_PRICE,DEED_DATE,SALES_CODE,BLDG_DESC,YR_CONSTR';

async function getJson(url, params) {
  const qs = new URLSearchParams({ f: 'json', ...params });
  const r = await fetch(url + '?' + qs.toString(), { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Parcel service answered ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(`Parcel service: ${j.error.message || 'error'}`);
  return j;
}
const sq = s => String(s).replace(/'/g, "''");

// "161018" (YYMMDD) -> { y: 2016, m: 10, d: 18, iso: '2016-10-18' }
function deedDate(s) {
  const m = String(s || '').match(/^(\d{2})(\d{2})(\d{2})$/);
  if (!m) return null;
  const yy = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const y = yy + (yy > 50 ? 1900 : 2000);
  return { y, m: mo, d, iso: `${y}-${m[2]}-${m[3]}` };
}

// Polygon -> [lon, lat] (average of the outer ring; fine at parcel scale).
function centroid(geom) {
  const ring = geom && geom.rings && geom.rings[0];
  if (!ring || !ring.length) return null;
  let x = 0, y = 0;
  for (const [px, py] of ring) { x += px; y += py; }
  return [x / ring.length, y / ring.length];
}
function metersBetween([lon1, lat1], [lon2, lat2]) {
  const R = 6371000, toR = Math.PI / 180;
  const dLat = (lat2 - lat1) * toR, dLon = (lon2 - lon1) * toR;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// ---- FHFA index ------------------------------------------------------------
let hpiMemo = null, hpiError = null, hpiErrorAt = 0;
const HPI_RETRY_MS = 24 * 60 * 60 * 1000;
// Refreshes monthly; when the download fails, keeps using the last saved copy
// (and says so through dataStatus()) rather than failing every estimate.
async function loadHpi(cacheFile) {
  if (hpiMemo && Date.now() - hpiMemo.fetchedAt < HPI_MAX_AGE_MS) return hpiMemo;
  let cached = hpiMemo;
  try {
    cached = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
    if (Date.now() - cached.fetchedAt < HPI_MAX_AGE_MS) return (hpiMemo = cached);
  } catch (e) { /* no cache yet */ }
  if (cached && Date.now() - hpiErrorAt < HPI_RETRY_MS) return (hpiMemo = cached);
  try {
    const fresh = await downloadHpi();
    hpiError = null; hpiErrorAt = 0;
    hpiMemo = fresh;
    try { await fs.writeFile(cacheFile, JSON.stringify(hpiMemo)); } catch (e) { /* cache is optional */ }
    return hpiMemo;
  } catch (e) {
    hpiError = e.message; hpiErrorAt = Date.now();
    console.warn('FHFA index download failed:', e.message);
    if (cached) return (hpiMemo = cached);
    throw e;
  }
}
async function downloadHpi() {
  const r = await fetch(HPI_URL, { signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`FHFA index download failed (${r.status})`);
  const text = await r.text();
  const index = {};
  for (const line of text.split(/\r?\n/)) {
    // "Camden, NJ (MSAD)",15804,2026,3,382.48,( 2.60)
    const m = line.match(/^"[^"]*",(\d+),(\d{4}),(\d),([\d.]+)/);
    if (m && m[1] === HPI_CBSA) index[`${m[2]}Q${m[3]}`] = Number(m[4]);
  }
  const keys = Object.keys(index).sort();
  if (!keys.length) throw new Error('FHFA index had no Camden metro rows');
  return { fetchedAt: Date.now(), index, latest: keys[keys.length - 1] };
}

// Something worth showing on the pages when the estimate data isn't updating:
// a failed download, or data that hasn't refreshed in 45+ days. null when fine.
const STALE_MS = 45 * 24 * 60 * 60 * 1000;
function dataWarning() {
  const day = t => new Date(t).toLocaleDateString('en-US', { timeZone: 'America/New_York' });
  const out = [];
  const s = salesStatus();
  if (s.error) out.push(`Couldn’t download the state’s sales data (${day(s.errorAt)}): ${s.error}.` + (s.fetchedAt ? ` Estimates use sales saved ${day(s.fetchedAt)}.` : ' Estimates fall back to sales through 2024.'));
  else if (s.fetchedAt && Date.now() - s.fetchedAt > STALE_MS) out.push(`The state’s sales data hasn’t refreshed since ${day(s.fetchedAt)}.`);
  if (hpiError) out.push(`Couldn’t download the FHFA price index (${day(hpiErrorAt)}): ${hpiError}.` + (hpiMemo ? ` Using the copy saved ${day(hpiMemo.fetchedAt)}.` : ''));
  else if (hpiMemo && Date.now() - hpiMemo.fetchedAt > STALE_MS) out.push(`The FHFA price index hasn’t refreshed since ${day(hpiMemo.fetchedAt)}.`);
  return out.length ? out.join(' ') : null;
}
// Growth factor from a sale's quarter to the newest quarter.
function hpiFactor(hpi, y, m) {
  const q = `${y}Q${Math.ceil(m / 3)}`;
  const from = hpi.index[q];
  return from ? hpi.index[hpi.latest] / from : null;
}

// ---- Subject parcel ----------------------------------------------------------
const STREET_WORDS = { AVE: 'AVENUE', ST: 'STREET', RD: 'ROAD', DR: 'DRIVE', LN: 'LANE', CT: 'COURT', PL: 'PLACE', BLVD: 'BOULEVARD', TER: 'TERRACE', CIR: 'CIRCLE' };
function townWords(s) {
  return new Set(String(s || '').toUpperCase().split(/[^A-Z]+/).filter(w => w.length > 2 && !['TWP', 'TOWNSHIP', 'BORO', 'BOROUGH', 'CITY', 'NJ'].includes(w)));
}
// Among several parcels, the one whose town shares a word with the address.
function pickByTown(features, town) {
  if (features.length <= 1) return features[0] || null;
  const words = townWords(town);
  const hits = features.filter(f => [...townWords(f.attributes.MUN_NAME)].some(w => words.has(w)));
  const muns = new Set((hits.length ? hits : features).map(f => f.attributes.PCL_MUN));
  return muns.size === 1 ? (hits[0] || features[0]) : null;
}
function parseParcelText(s) {
  const t = String(s || '').toUpperCase();
  const b = t.match(/BLOCK\s*([\w.]+)/), l = t.match(/LOT\s*([\w.]+)/);
  return b && l ? { block: b[1].replace(/\.$/, ''), lot: l[1].replace(/\.$/, '') } : null;
}

// Block / lot as the state writes them: court and county records drop trailing
// zeros ("1.1" for block 1.10), so try those spellings too.
function parcelSpellings(v) {
  const s = String(v || '').trim().toUpperCase();
  const out = new Set([s]);
  const m = s.match(/^(\d+)\.(\d+)$/);
  if (m) for (let d = m[2]; d.length < 3; ) { d += '0'; out.add(m[1] + '.' + d); }
  if (/^\d+\.0+$/.test(s)) out.add(s.replace(/\.0+$/, ''));
  return [...out];
}
const DIRECTIONS = ['N', 'S', 'E', 'W', 'NORTH', 'SOUTH', 'EAST', 'WEST'];
function streetParts(s) {
  const m = String(s || '').split(',')[0].toUpperCase().trim().match(/^(\d+[A-Z]?)(?:-\d+[A-Z]?)?\s+(.+)$/);
  if (!m) return null;
  const words = m[2].split(/[\s.]+/).filter(Boolean).map(w => STREET_WORDS[w] || w);
  return { num: m[1], words, name: words.find(w => !DIRECTIONS.includes(w)) || words[0] };
}
// Same house number and the same street name word, whole words only (ELM is not BELMONT).
function sameStreet(propLoc, want) {
  const p = streetParts(propLoc);
  return !!(p && want && p.num === want.num && p.words.includes(want.name));
}

// hints: { address, town, block, lot }
async function findSubject(county, hints) {
  const prefix = COUNTY_PREFIX[county];
  if (!prefix) throw new Error('No parcel data for this county');
  const base = { outFields: FIELDS, returnGeometry: 'true', outSR: '4326' };
  const town = hints.town || String(hints.address || '').split(',').slice(1).join(' ');
  const want = streetParts(hints.address);
  let byParcel = null;
  if (hints.block && hints.lot) {
    const list = a => a.map(v => `'${sq(v)}'`).join(',');
    const j = await getJson(PARCELS_URL, { ...base, where: `PCL_MUN LIKE '${prefix}%' AND PCLBLOCK IN (${list(parcelSpellings(hints.block))}) AND PCLLOT IN (${list(parcelSpellings(hints.lot))})` });
    let feats = j.features || [];
    const atAddress = feats.filter(f => sameStreet(f.attributes.PROP_LOC, want));
    if (atAddress.length) feats = atAddress;
    byParcel = pickByTown(feats, town);
    // The block / lot agrees with the address (or there is no address to check): done.
    if (byParcel && (!want || atAddress.length)) return { feature: byParcel, via: 'block / lot' };
  }
  if (want) {
    const j = await getJson(PARCELS_URL, { ...base, where: `PCL_MUN LIKE '${prefix}%' AND PROP_LOC LIKE '${sq(want.num)} %${sq(want.name.slice(0, 4))}%'` });
    const hit = pickByTown((j.features || []).filter(f => sameStreet(f.attributes.PROP_LOC, want)), town);
    if (hit) return { feature: hit, via: 'address' };
  }
  return byParcel ? { feature: byParcel, via: 'block / lot' } : null;
}

// ---- Estimate ----------------------------------------------------------------
function quantile(sorted, p) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}
const round = (n, to = 1000) => Math.round(n / to) * to;
// Bump when the method changes, so saved estimates get worked out again.
const METHOD_VERSION = 6;

async function estimateValue({ county, address, town, block, lot, hpiCacheFile, salesCacheFile, asOf }) {
  const subject = await findSubject(county, { address, town, block, lot });
  if (!subject) return { error: 'Couldn’t find this address in the state parcel records' };
  const s = subject.feature.attributes;
  const at = centroid(subject.feature.geometry);
  if (!s.NET_VALUE || s.NET_VALUE < 1000) return { error: 'The parcel has no assessed value on file', subject: subjectOut(s, subject.via) };
  if (!at) return { error: 'The parcel has no map shape to search around', subject: subjectOut(s, subject.via) };
  const hpi = await loadHpi(hpiCacheFile);

  // Comps: the state's sales files first (sales through a few months ago);
  // the parcel layer's own sale fields (which stop at the end of 2024) if
  // those can't be had.
  const sales = salesCacheFile ? await loadSales(salesCacheFile).catch(() => null) : null;
  // asOf (backtests only): pretend it's that date, using only sales before it.
  const view = sales && asOf ? { ...sales, newest: asOf, byParcel: { get: k => (sales.byParcel.get(k) || []).filter(x => x.date < asOf) } } : sales;
  const found = view ? await recentComps(s, at, hpi, view) : null;
  const { comps, radius, saleYears, source } = found && trim(found.comps).length >= 3 ? found : await layerComps(s, at, hpi);
  return finish(s, subject, hpi, comps, radius, saleYears, source);
}

// Residential parcels near the subject, matched by block / lot to state sales.
async function recentComps(s, at, hpi, sales) {
  // A mistyped deed date in the files (e.g. 2033) must not push "recent" into the future.
  const today = new Date().toISOString().slice(0, 10);
  const newest = new Date((sales.newest && sales.newest <= today ? sales.newest : today) + 'T00:00:00Z');
  const cutoff = new Date(Date.UTC(newest.getUTCFullYear(), newest.getUTCMonth() - RECENT_MONTHS, newest.getUTCDate())).toISOString().slice(0, 10);
  const subjectKey = salesKey(s.PCL_MUN, s.PCLBLOCK, s.PCLLOT);
  const parcels = new Map();
  const gather = (since) => {
    const out = [];
    for (const [k, list] of parcels) {
      if (k === subjectKey) continue;
      const sale = (sales.byParcel.get(k) || []).filter(x => x.date >= since && x.date <= today).sort((a, b) => b.date < a.date ? -1 : 1)[0];
      if (!sale) continue;
      const p = list[0];
      // Condos share a block / lot; then the sale's own assessment is the one to use.
      const assessed = list.length === 1 && p.NET_VALUE ? p.NET_VALUE : sale.assessed;
      const factor = hpiFactor(hpi, +sale.date.slice(0, 4), +sale.date.slice(5, 7));
      if (!assessed || !factor) continue;
      const adjusted = sale.price * factor;
      out.push({
        address: String(p.PROP_LOC || sale.address || '').trim(), saleDate: sale.date, salePrice: sale.price,
        adjustedPrice: round(adjusted, 100), assessed, bldg: p.BLDG_DESC || '', yearBuilt: sale.yearBuilt || p.YR_CONSTR || null,
        sqft: sale.sqft || null, distanceM: Math.round(metersBetween(at, p.at)), ratio: adjusted / assessed, adjusted
      });
    }
    return out;
  };
  let comps = [], radius = null;
  for (const r of RADII_M) {
    for (let page = 0; page < 5; page++) {
      const j = await getJson(PARCELS_URL, {
        where: `PCL_MUN='${sq(s.PCL_MUN)}' AND PROP_CLASS='2'`,
        geometry: `${at[0]},${at[1]}`, geometryType: 'esriGeometryPoint', inSR: '4326', spatialRel: 'esriSpatialRelIntersects',
        distance: String(r), units: 'esriSRUnit_Meter', outFields: 'PCLBLOCK,PCLLOT,PCLQCODE,PROP_LOC,NET_VALUE,BLDG_DESC,YR_CONSTR',
        returnGeometry: 'false', returnCentroid: 'true', outSR: '4326', orderByFields: 'OBJECTID',
        resultOffset: String(page * 2000), resultRecordCount: '2000'
      });
      for (const f of j.features || []) {
        if (!f.centroid) continue;
        const k = salesKey(s.PCL_MUN, f.attributes.PCLBLOCK, f.attributes.PCLLOT);
        if (!parcels.has(k)) parcels.set(k, []);
        if (!parcels.get(k).some(x => x.PCLQCODE === f.attributes.PCLQCODE)) parcels.get(k).push({ ...f.attributes, at: [f.centroid.x, f.centroid.y] });
      }
      if (!j.exceededTransferLimit) break;
    }
    comps = gather(cutoff);
    radius = r;
    if (trim(comps).length >= MIN_COMPS) break;
  }
  // Few recent sales even 2 miles out: take everything the files have.
  if (trim(comps).length < MIN_COMPS) comps = gather('');
  if (!comps.length) return null;
  const years = comps.map(c => +c.saleDate.slice(0, 4));
  return { comps, radius, saleYears: [Math.min(...years), Math.max(...years)], source: 'NJ SR1A sales through ' + newest.toISOString().slice(0, 10) };
}

async function layerComps(s, at, hpi) {
  // The newest deed year in this town decides the look-back window.
  const newest = await getJson(PARCELS_URL, {
    where: `PCL_MUN='${sq(s.PCL_MUN)}' AND SALE_PRICE>=${MIN_PRICE} AND DEED_DATE LIKE '2%'`,
    outFields: 'DEED_DATE', orderByFields: 'DEED_DATE DESC', resultRecordCount: '1', returnGeometry: 'false'
  });
  const newestYear = deedDate(((newest.features || [])[0] || {}).attributes?.DEED_DATE)?.y || new Date().getFullYear() - 1;
  const years = Array.from({ length: SALE_YEARS }, (_, i) => String((newestYear - i) % 100).padStart(2, '0'));

  let comps = [], radius = null;
  for (const r of RADII_M) {
    const j = await getJson(PARCELS_URL, {
      where: `PCL_MUN='${sq(s.PCL_MUN)}' AND PROP_CLASS='2' AND SALE_PRICE>=${MIN_PRICE} AND NET_VALUE>=10000 AND (${years.map(y => `DEED_DATE LIKE '${y}%'`).join(' OR ')})`,
      geometry: `${at[0]},${at[1]}`, geometryType: 'esriGeometryPoint', inSR: '4326', spatialRel: 'esriSpatialRelIntersects',
      distance: String(r), units: 'esriSRUnit_Meter', outFields: FIELDS, returnGeometry: 'true', outSR: '4326', resultRecordCount: '500'
    });
    comps = (j.features || []).filter(f => !(f.attributes.PCLBLOCK === s.PCLBLOCK && f.attributes.PCLLOT === s.PCLLOT))
      .map(f => compOut(f, at, hpi)).filter(Boolean);
    radius = r;
    if (trim(comps).length >= MIN_COMPS) break;
  }
  return { comps, radius, saleYears: [Number('20' + years[years.length - 1]), Number('20' + years[0])], source: 'parcel layer sales' };
}

function finish(s, subject, hpi, comps, radius, saleYears, source) {
  const used = trim(comps);
  if (used.length < 3) return { error: `Only ${used.length} usable sale${used.length === 1 ? '' : 's'} nearby in ${s.MUN_NAME}`, subject: subjectOut(s, subject.via) };
  const ratios = used.map(c => c.ratio).sort((a, b) => a - b);
  const mid = quantile(ratios, 0.5);
  // Backtested on 1,600 Camden County 2024 sales: a house assessed above nearly
  // every nearby sale gets overestimated (assessments there run out of line),
  // so the estimate never goes past what the 15 nearest homes sell for
  // (their 90th percentile, today's prices).
  const nearest = [...used].sort((a, b) => a.distanceM - b.distanceM).slice(0, 15).map(c => c.adjusted).sort((a, b) => a - b);
  const cap = quantile(nearest, 0.9);
  // Averaged with what the closest homes assessed within 20% of this one sold
  // for (up to 10, today's prices). Backtested on 200 Camden 2026 sales: median
  // miss 9.3% -> 8.9%, within 10% 51% -> 54%.
  let raw = s.NET_VALUE * mid;
  const similar = used.filter(c => Math.abs(c.assessed / s.NET_VALUE - 1) <= 0.2).sort((a, b) => a.distanceM - b.distanceM).slice(0, 10);
  const similarPrice = similar.length >= 3 ? quantile(similar.map(c => c.adjusted).sort((a, b) => a - b), 0.5) : null;
  if (similarPrice) raw = (raw + similarPrice) / 2;
  // The house's own last sale, if recent and at a market-looking price.
  let ownSale = null;
  const od = deedDate(s.DEED_DATE);
  if (od && s.SALE_PRICE >= MIN_PRICE && (Date.now() - Date.UTC(od.y, od.m - 1, od.d || 1)) < OWN_SALE_MAX_YEARS * 365.25 * 864e5) {
    const f = hpiFactor(hpi, od.y, od.m);
    const adj = f ? s.SALE_PRICE * f : null;
    if (adj && adj / s.NET_VALUE >= mid / 2 && adj / s.NET_VALUE <= mid * 2) ownSale = { date: od.iso, price: s.SALE_PRICE, adjusted: adj };
  }
  // Backtested on 94 Camden 2026 resales with a 2019-2024 sale: half weight on
  // the indexed own sale took the median miss from 9.3% to 7.9%.
  if (ownSale) raw = raw * (1 - OWN_SALE_WEIGHT) + ownSale.adjusted * OWN_SALE_WEIGHT;
  const value = Math.min(raw, cap);
  const scale = value / raw;
  // Low confidence where the backtest missed by 20%+ about half the time: the
  // nearby sales disagree with each other, or the house is assessed above or
  // below nearly all of them.
  const spread = quantile(ratios.map(r => Math.abs(r / mid - 1)).sort((a, b) => a - b), 0.5);
  const rank = used.filter(c => c.assessed < s.NET_VALUE).length / used.length;
  const why = [];
  if (spread >= 0.15) why.push('nearby sales vary a lot for their assessments');
  if (rank >= 0.95) why.push('assessed higher than nearly every nearby sale');
  if (rank < 0.05) why.push('assessed lower than nearly every nearby sale');
  return {
    value: round(value),
    low: round(s.NET_VALUE * quantile(ratios, 0.25) * scale),
    high: round(Math.min(s.NET_VALUE * quantile(ratios, 0.75), cap * 1.1)),
    ratio: Math.round(mid * 1000) / 1000,
    similarPrice: similarPrice ? round(similarPrice) : null,
    ownSale: ownSale ? { date: ownSale.date, price: ownSale.price, adjusted: round(ownSale.adjusted) } : null,
    similarCount: similarPrice ? similar.length : 0,
    capped: value < raw ? round(raw) : null,
    confidence: why.length ? 'low' : 'normal',
    confidenceWhy: why,
    method: METHOD_VERSION,
    compCount: used.length,
    radiusM: radius,
    saleYears,
    newestSale: used.reduce((m, c) => c.saleDate > m ? c.saleDate : m, ''),
    source,
    indexedTo: hpi.latest,
    subject: subjectOut(s, subject.via),
    comps: used.sort((a, b) => a.distanceM - b.distanceM).slice(0, 12).map(({ ratio, adjusted, ...c }) => c),
    computedAt: new Date().toISOString()
  };
}

// Drops outliers: anything below half or above double the middle ratio is
// almost always a non-market sale (sheriff deed, family, bulk) or a teardown.
function trim(comps) {
  if (comps.length < 3) return comps;
  const mid = quantile(comps.map(c => c.ratio).sort((a, b) => a - b), 0.5);
  return comps.filter(c => c.ratio >= mid / 2 && c.ratio <= mid * 2);
}
function compOut(f, at, hpi) {
  const a = f.attributes;
  const d = deedDate(a.DEED_DATE);
  if (!d || !a.NET_VALUE) return null;
  const factor = hpiFactor(hpi, d.y, d.m);
  if (!factor) return null;
  const adjusted = a.SALE_PRICE * factor;
  const c = centroid(f.geometry);
  return {
    address: String(a.PROP_LOC || '').trim(), saleDate: d.iso, salePrice: a.SALE_PRICE,
    adjustedPrice: round(adjusted, 100), assessed: a.NET_VALUE, bldg: a.BLDG_DESC || '', yearBuilt: a.YR_CONSTR || null,
    distanceM: c ? Math.round(metersBetween(at, c)) : null, ratio: adjusted / a.NET_VALUE, adjusted
  };
}
function subjectOut(a, via) {
  return {
    address: String(a.PROP_LOC || '').trim(), town: a.MUN_NAME, munCode: a.PCL_MUN, block: a.PCLBLOCK, lot: a.PCLLOT,
    assessed: a.NET_VALUE, bldg: a.BLDG_DESC || '', yearBuilt: a.YR_CONSTR || null, propClass: a.PROP_CLASS, via
  };
}

module.exports = { estimateValue, deedDate, parseParcelText, loadHpi, dataWarning, METHOD_VERSION };
