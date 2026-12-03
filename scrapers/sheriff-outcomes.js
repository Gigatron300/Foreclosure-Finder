// Sheriff sale outcomes (Camden and Burlington; one store per county).
//
// The nightly CivilView scrape only sees the OPEN sale list, so a property that
// leaves the list (bought back, sold, bankruptcy, cancelled, ...) used to vanish
// along with its "On Sheriff Sale" tag. This module keeps those properties:
//
//   1. Every Camden listing seen on the open list is remembered by sheriff #.
//   2. The Sold\Cancelled list is fetched in ONE plain HTTP request (no browser).
//   3. For rows we care about (a listing we tracked, a Camden Pipeline case or a
//      Camden Log property at the same address) the detail page is fetched for the
//      Current Status + status history. Detail fetches are capped per run because
//      Camden's CivilView walls an IP after a few dozen detail pages a day.
//   4. classifyOutcome() turns that into a tag: Plaintiff buy back, Sold to 3rd
//      party, Bankruptcy, Settled, Dismissed/vacated, Cancelled, Off sale list.
//
// Stored in data/sheriff-outcomes.json keyed by sheriff number.

const fs = require('fs').promises;
const path = require('path');
const { parseAddress, applyBurlingtonTown } = require('./civilview');
const { streetKey, docketKey, cleanListingStreet } = require('./camden-log');

const BASE = 'https://salesweb.civilview.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const delay = ms => new Promise(r => setTimeout(r, ms));

// ---- Outcome classification ---------------------------------------------------

const OUTCOMES = {
  BUYBACK: {
    label: 'Plaintiff Owned', tone: 'good', rank: 1,
    advice: 'The lender bought it back at the sale. It is now bank-owned: buy it from the plaintiff / servicer.'
  },
  BANKRUPTCY: {
    label: 'Bankruptcy', tone: 'warn', rank: 2,
    advice: 'Bankruptcy filed, so the sale is stayed. Hold off until the stay is lifted or the bankruptcy is dismissed.'
  },
  CANCELLED: {
    label: 'Sale cancelled', tone: 'info', rank: 3,
    advice: 'Sale cancelled. Check the docket for why (loss mitigation, reinstatement, dismissal). It may be relisted.'
  },
  OFF_LIST: {
    label: 'Off sale list', tone: 'info', rank: 4,
    advice: 'Left the open sale list without a final status yet. Recheck later.'
  },
  PURCHASED: {
    label: 'Sold to 3rd party', tone: 'muted', rank: 5,
    advice: 'Sold at the sheriff sale to an outside bidder. Possible surplus funds for the owner.'
  },
  SETTLED: {
    label: 'Settled', tone: 'muted', rank: 6,
    advice: 'Settled before the sale (reinstated or paid off). The amount is what the plaintiff\'s attorney reported. Likely wrapped.'
  },
  DISMISSED: {
    label: 'Dismissed / vacated', tone: 'muted', rank: 7,
    advice: 'The court case is closed, or it was vacated with no new judgment or writ since. Likely dismissed and wrapped.'
  }
};

const VACATE_RE = /\bVACAT/i;

function statusKind(status) {
  const s = String(status || '').toLowerCase();
  if (/buy\s*-?\s*back/.test(s)) return 'BUYBACK';
  if (/purchas|\bsold\b|third party|3rd party/.test(s)) return 'PURCHASED';
  if (/bankrupt/.test(s)) return 'BANKRUPTCY';
  if (/settl/.test(s)) return 'SETTLED';
  if (/vacat|dismiss|withdr/.test(s)) return 'DISMISSED';
  if (/cancel/.test(s)) return 'CANCELLED';
  return 'OFF_LIST';
}

// rec: a stored record (currentStatus, statusHistory).
// docketActions: the matched Pipeline case's courtCaseActions ([{docketText, filedDate}]).
// A decisive event anywhere in the history beats CivilView's Current Status line,
// which is often left on a later "Scheduled" or adjournment row (sale dates that
// were booked before the settlement / sale and never happened). Priority:
// buy back > 3rd party purchase > settled > whatever Current Status says.
const DECISIVE = [
  ['BUYBACK', /buy\s*-?\s*back/i],
  ['PURCHASED', /purchas|\bsold\b|third party|3rd party/i],
  ['SETTLED', /settl/i]
];

const REVIVE_RE = /FINAL JUDGMENT|WRIT OF EXECUTION|AMENDED COMPLAINT/i;
// "3/4/2026" or "03/06/2026" -> sortable number (0 when missing).
function usDateValue(s) {
  const m = String(s || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? +m[3] * 10000 + +m[1] * 100 + +m[2] : 0;
}

// courtCase: the matched Camden Pipeline case (courtStatus), when there is one.
function classifyOutcome(rec, docketActions, courtCase) {
  const history = Array.isArray(rec.statusHistory) ? rec.statusHistory : [];
  const current = rec.currentStatus || (history.length ? history[history.length - 1].status : '');
  const lastRow = re => [...history].reverse().find(h => re.test(h.status));
  const reasons = [];

  let key = statusKind(current);
  let row = null; // the history row the tag is based on
  for (const [k, re] of DECISIVE) {
    const hit = lastRow(re);
    if (hit) { key = k; row = hit; break; }
  }
  if (row && !new RegExp(DECISIVE.find(d => d[0] === key)[1]).test(current)) {
    reasons.push(`CivilView's current status still reads "${current}", but the history has ${row.status} on ${row.date}.`);
  }

  const actions = (docketActions || []).filter(a => a && a.docketText);
  const actDate = a => usDateValue(a.filedDate || a.entryDate);
  const vacates = actions.filter(a => VACATE_RE.test(a.docketText));
  const vacate = vacates.length ? vacates.reduce((x, y) => (actDate(y) > actDate(x) ? y : x)) : null;
  // Activity that restarts the foreclosure: a new judgment, writ or amended complaint.
  const revivals = actions.filter(a => REVIVE_RE.test(a.docketText));
  const lastRevivalAfter = t => revivals.filter(a => actDate(a) > t).sort((a, b) => actDate(a) - actDate(b));

  // A vacate on the docket means a dismissal only when nothing restarted the case
  // after it. Plaintiffs also vacate their own judgment to fix it (add missed heirs
  // or spouses), then file an amended complaint and get a new judgment and writ.
  // The court marking the case CLOSED is the stronger signal.
  const hadDefAdj = history.some(h => /defendant adjourn/i.test(h.status));
  const courtClosed = String((courtCase && courtCase.courtStatus) || '').toUpperCase() === 'CLOSED';
  if (!row && key !== 'BANKRUPTCY') {
    if (courtClosed) {
      if (key !== 'DISMISSED') reasons.push(`CivilView says ${current || 'off list'}, and the court case is marked CLOSED.`);
      key = 'DISMISSED';
    } else if (vacate && hadDefAdj && !lastRevivalAfter(actDate(vacate)).length) {
      if (key !== 'DISMISSED') reasons.push(`CivilView says ${current || 'off list'}; a defendant adjournment plus a vacate on the docket, with no new judgment or writ since, means it was likely dismissed.`);
      key = 'DISMISSED';
    }
  }
  if (!row && key === 'BANKRUPTCY') row = lastRow(/bankrupt/i) || null;
  if (!row && current) row = [...history].reverse().find(h => h.status === current && (!rec.currentStatusDate || h.date === rec.currentStatusDate)) || null;

  // Not a final outcome, but the case moved again after it: say so.
  if (!['BUYBACK', 'PURCHASED', 'SETTLED', 'DISMISSED'].includes(key)) {
    const since = usDateValue(rec.currentStatusDate || (row && row.date));
    const later = lastRevivalAfter(since);
    if (later.length) {
      const pick = re => later.filter(a => re.test(a.docketText)).pop();
      const parts = [
        [pick(/FINAL JUDGMENT/i), 'new final judgment'],
        [pick(/WRIT OF EXECUTION/i), 'writ of execution'],
        [pick(/AMENDED COMPLAINT/i), 'amended complaint']
      ].filter(p => p[0]).sort((x, y) => actDate(x[0]) - actDate(y[0]))
        .map(([a, what]) => `${what} ${a.filedDate || a.entryDate}`);
      reasons.push(`The case kept going after this: ${parts.join(', ')}. A new sheriff sale is likely.`);
    }
  }

  const meta = OUTCOMES[key];
  const amount = row && row.amount && !/^\$?0(\.00)?$/.test(row.amount.replace(/,/g, '')) ? row.amount : '';
  return {
    key,
    label: meta.label,
    tone: meta.tone,
    rank: meta.rank,
    advice: meta.advice,
    // The date the outcome happened: the deciding row itself, else the Current Status date.
    date: (row && row.date) || rec.currentStatusDate || (history.length ? history[history.length - 1].date : '') || '',
    amount,
    party: (row && row.name) || '',
    basis: row ? { status: row.status, date: row.date } : null,
    status: current || '',
    statusDate: rec.currentStatusDate || '',
    vacate: vacate ? { date: vacate.filedDate || vacate.entryDate || '', text: String(vacate.docketText).slice(0, 200) } : null,
    // Older field names, still read by the Camden Log.
    buyBackAmount: key === 'BUYBACK' ? amount : '',
    filedBy: (row && row.name) || '',
    notes: reasons
  };
}

// ---- HTML parsing (plain HTTP, no browser) -------------------------------------

// keepLines: <br> becomes a newline (Burlington's detail address is STREET<br/>TOWN NJ ZIP).
const decode = (s, keepLines) => String(s || '')
  .replace(/<br\s*\/?>/gi, keepLines ? '\n' : ' ')
  .replace(/<[^>]+>/g, '')
  .replace(/&amp;/g, '&').replace(/&colon;/g, ':').replace(/&#39;|&#x27;/g, "'")
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(Number(n)))
  .replace(keepLines ? /[^\S\n]+/g : /\s+/g, ' ')
  .replace(/ *\n */g, '\n').trim();

function rowsOf(html) {
  const rows = [];
  const re = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = re.exec(html))) {
    const cells = [];
    const cre = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    let c;
    while ((c = cre.exec(m[1]))) cells.push(c[1]);
    rows.push({ raw: m[1], cells });
  }
  return rows;
}

// Sold\Cancelled search results: link, Sheriff #, Sales Date, Plaintiff, Defendant, Address.
function parseSoldList(html) {
  const out = [];
  for (const r of rowsOf(html)) {
    const id = (r.raw.match(/SaleDetails\?PropertyId=(\d+)/) || [])[1];
    if (!id || r.cells.length < 6) continue;
    out.push({
      civId: id,
      detailUrl: `${BASE}/Sales/SaleDetails?PropertyId=${id}`,
      sheriffNumber: decode(r.cells[1]),
      salesDate: decode(r.cells[2]),
      plaintiff: decode(r.cells[3]),
      defendant: decode(r.cells[4]),
      fullAddress: decode(r.cells[5])
    });
  }
  return out;
}

function parseDetail(html) {
  const fields = {};
  const fre = /sale-detail-label">([\s\S]*?)<\/div>\s*<div[^>]*sale-detail-value[^>]*>([\s\S]*?)<\/div>/gi;
  let m;
  let addressLines = '';
  while ((m = fre.exec(html))) {
    const key = decode(m[1]).replace(/:$/, '').toLowerCase();
    fields[key] = decode(m[2]);
    if (!addressLines && key.includes('address')) addressLines = decode(m[2], true);
  }
  const get = label => {
    const k = Object.keys(fields).find(f => f.includes(label));
    return k ? fields[k] : '';
  };
  const cur = html.match(/Current Status:\s*([^<]*?)\s*-\s*(\d{1,2}\/\d{1,2}\/\d{4})\s*\)/i)
    || html.match(/Current Status:\s*([^<)]*)\)/i);
  const histStart = html.search(/Status History/i);
  const history = [];
  if (histStart >= 0) {
    for (const r of rowsOf(html.slice(histStart))) {
      if (r.cells.length < 2) continue;
      const date = decode(r.cells[1]);
      if (!/\d{1,2}\/\d{1,2}\/\d{4}/.test(date)) continue;
      history.push({ status: decode(r.cells[0]), date, amount: decode(r.cells[2] || ''), name: decode(r.cells[3] || '') });
    }
  }
  const upsetRaw = get('upset') || get('debt') || get('judgment');
  return {
    itemCount: Object.keys(fields).length,
    sheriffNumber: get('sheriff'),
    courtCase: get('court case'),
    salesDate: get('sales date'),
    plaintiff: get('plaintiff'),
    defendant: get('defendant'),
    fullAddress: get('address'),
    addressLines,                    // same, with the line breaks kept
    description: get('description'),
    upset: parseFloat(String(upsetRaw).replace(/[$,]/g, '')) || null,
    attorney: get('attorney'),
    parcel: get('parcel'),
    currentStatus: cur ? decode(cur[1]) : (history.length ? history[history.length - 1].status : ''),
    currentStatusDate: cur && cur[2] ? cur[2] : (history.length ? history[history.length - 1].date : ''),
    statusHistory: history
  };
}

// Minimal cookie-carrying HTTP session. CivilView needs the session to have hit
// the county's search page before detail pages work.
function makeSession(countyId) {
  const jar = new Map();
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const store = res => {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
    for (const c of list) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  };
  async function request(url, opts = {}) {
    const res = await fetch(url, {
      ...opts,
      redirect: 'manual',
      headers: { 'User-Agent': UA, Cookie: cookieHeader(), ...(opts.headers || {}) },
      signal: AbortSignal.timeout(45000)
    });
    store(res);
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location') || '';
      return { status: res.status, redirect: loc, text: '' };
    }
    return { status: res.status, text: await res.text() };
  }
  const searchUrl = `${BASE}/Sales/SalesSearch?countyId=${countyId}`;
  return {
    async open() { return request(searchUrl); },
    async soldList() {
      await request(searchUrl);
      const body = new URLSearchParams({
        IsOpen: 'false', SheriffNumber: '', PropertyStatusDate: '', MonthNumber: '0',
        PlaintiffTitle: '', DefendantTitle: '', Address: '', CityDesc: ''
      });
      const r = await request(searchUrl, {
        method: 'POST', body: body.toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: searchUrl }
      });
      return r.text;
    },
    async detail(url) {
      const r = await request(url, { headers: { Referer: searchUrl } });
      return r.text;
    },
    async reset() { jar.clear(); await request(searchUrl); }
  };
}

// ---- Matching ------------------------------------------------------------------

const townWords = s => new Set(String(s || '').toUpperCase().split(/[^A-Z]+/)
  .filter(w => w.length > 2 && !['TWP', 'TOWNSHIP', 'BOROUGH', 'CITY', 'BORO'].includes(w)));
const townsOverlap = (a, b) => {
  const A = townWords(a), B = townWords(b);
  if (!A.size || !B.size) return true;
  for (const w of A) if (B.has(w)) return true;
  return false;
};

// Burlington: the Burlington parser, with the legal municipality as the city
// ("MARLTON" -> EVESHAM TWP) so it matches the Burlington Pipeline's towns.
function splitListingAddress(full, countyName = 'Camden', description = '') {
  if (countyName === 'Burlington') {
    const p = applyBurlingtonTown({ county: 'Burlington', rawAddress: String(full || ''), description });
    return { street: p.address || String(full || '').replace(/\s+/g, ' ').trim(), city: p.city || '', zip: p.zipCode || '' };
  }
  const a = parseAddress(cleanListingStreet(full), 'NJ');
  return { street: a.address || full, city: a.city, zip: a.zipCode };
}

// Index of things we care about, used to decide which Sold\Cancelled rows deserve
// a detail fetch, and later to attach records to Pipeline cases.
function buildInterestIndex(cases, logProperties) {
  const byStreet = new Map();
  const byDocket = new Map();
  const add = (street, town, ref) => {
    const k = streetKey(street);
    if (!k) return;
    if (!byStreet.has(k)) byStreet.set(k, []);
    byStreet.get(k).push({ town, ref });
  };
  for (const c of cases || []) {
    if (c.propertyAddress) add(c.propertyAddress, c.town, { case: c });
    const dk = docketKey(c.courtDocketNumber);
    if (dk) byDocket.set(dk, c);
  }
  for (const p of logProperties || []) {
    if (!p.address) continue;
    const [street, ...rest] = String(p.address).split(',');
    add(street, rest.join(' '), { log: p });
  }
  return {
    byDocket,
    matchAddress(street, city) {
      const list = byStreet.get(streetKey(street)) || [];
      return list.filter(x => townsOverlap(x.town, city)).map(x => x.ref);
    },
    caseFor(rec) {
      const byD = byDocket.get(docketKey(rec.courtCase));
      if (byD) return byD;
      const hits = this.matchAddress(rec.street, rec.city).filter(r => r.case).map(r => r.case);
      if (!hits.length) return null;
      // Prefer an OPEN case, then the newest filing.
      return hits.sort((a, b) =>
        ((String(b.courtStatus).toUpperCase() === 'OPEN') - (String(a.courtStatus).toUpperCase() === 'OPEN'))
        || String(b.filingDateISO || '').localeCompare(String(a.filingDateISO || '')))[0];
    }
  };
}

// ---- Store ---------------------------------------------------------------------

async function readStore(file) {
  try {
    const d = JSON.parse(await fs.readFile(file, 'utf8'));
    d.records = d.records || {};
    return d;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return { records: {}, lastScan: null };
  }
}
async function writeStore(file, data) {
  const tmp = file + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(data, null, 2));
  await fs.rename(tmp, file);
}

const FINAL = new Set(['BUYBACK', 'PURCHASED', 'SETTLED']);
const daysAgo = iso => iso ? (Date.now() - new Date(iso).getTime()) / 86400000 : Infinity;
const parseUsDate = s => {
  const m = String(s || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? new Date(+m[3], +m[1] - 1, +m[2]) : null;
};

// Should this record's detail page be (re)fetched this run?
function needsDetail(rec, row) {
  if (!rec || !rec.detailFetchedAt) return 1;                       // never fetched
  if (row && rec.salesDate !== row.salesDate) return 2;             // date moved
  const kind = statusKind(rec.currentStatus);
  if (FINAL.has(kind)) return daysAgo(rec.detailFetchedAt) > 60 ? 9 : 0;
  // Bankruptcy / cancelled / adjourned keep evolving; look weekly for ~8 months.
  const sale = parseUsDate(rec.salesDate);
  const recent = !sale || (Date.now() - sale.getTime()) / 86400000 < 240;
  return recent && daysAgo(rec.detailFetchedAt) > 7 ? 5 : 0;
}

// ---- Scan ----------------------------------------------------------------------

async function scanSheriffOutcomes({
  file, openListings = [], cases = [], logProperties = [],
  countyId = 1, countyName = 'Camden',
  maxDetails = Number(process.env.SHERIFF_OUTCOME_MAX_DETAILS) || 40,
  delayMs = 1500, log = console.log
}) {
  const store = await readStore(file);
  const recs = store.records;
  const now = new Date().toISOString();
  const summary = { tracked: 0, dropped: 0, soldRows: 0, interesting: 0, fetched: 0, failed: 0, stoppedEarly: false };

  // 1. Remember every open listing; mark ones that left the list.
  const open = openListings.filter(l => String(l.county || '').toLowerCase() === countyName.toLowerCase() && l.sheriffNumber);
  const openSet = new Set(open.map(l => l.sheriffNumber));
  for (const l of open) {
    const r = recs[l.sheriffNumber] || (recs[l.sheriffNumber] = { sheriffNumber: l.sheriffNumber, firstSeenOpen: now });
    Object.assign(r, {
      onOpenList: true, lastSeenOpen: now, droppedAt: null,
      courtCase: l.courtCase || r.courtCase || '',
      street: l.address || r.street || '', city: l.city || l.township || r.city || '', zip: l.zipCode || r.zip || '',
      salesDate: l.salesDate || r.salesDate || '',
      plaintiff: l.plaintiff || r.plaintiff || '', defendant: l.defendant || r.defendant || '',
      upset: Number(l.debtAmount) > 0 ? l.debtAmount : (r.upset || null),
      openDetailUrl: l.detailUrl || r.openDetailUrl || ''
    });
    if (Array.isArray(l.statusHistory) && l.statusHistory.length && !r.detailFetchedAt) {
      r.statusHistory = l.statusHistory;
      r.currentStatus = l.status || '';
    }
  }
  // An empty open list means the scrape failed, not that every sale vanished.
  if (open.length) {
    for (const r of Object.values(recs)) {
      if (r.onOpenList && !openSet.has(r.sheriffNumber)) { r.onOpenList = false; r.droppedAt = now; summary.dropped++; }
    }
  }

  // 2. Sold\Cancelled list (one request).
  const session = makeSession(countyId);
  let soldRows = [];
  try {
    soldRows = parseSoldList(await session.soldList());
  } catch (e) {
    log(`  ⚠️ Sold/Cancelled list fetch failed: ${e.message}`);
  }
  summary.soldRows = soldRows.length;
  const index = buildInterestIndex(cases, logProperties);

  const queue = [];
  for (const row of soldRows) {
    const addr = splitListingAddress(row.fullAddress, countyName);
    const known = recs[row.sheriffNumber];
    const interested = !!known || index.matchAddress(addr.street, addr.city).length > 0;
    if (!interested) continue;
    summary.interesting++;
    const r = known || (recs[row.sheriffNumber] = { sheriffNumber: row.sheriffNumber, firstSeenSold: now });
    const prio = needsDetail(r, row);
    Object.assign(r, {
      onSoldList: true, lastSeenSold: now, civId: row.civId, detailUrl: row.detailUrl,
      street: r.street || addr.street, city: r.city || addr.city, zip: r.zip || addr.zip,
      plaintiff: r.plaintiff || row.plaintiff, defendant: r.defendant || row.defendant
    });
    if (r.onOpenList && !openSet.has(r.sheriffNumber)) r.onOpenList = false;
    if (prio) queue.push({ r, row, prio });
    r.salesDate = row.salesDate || r.salesDate;
  }
  queue.sort((a, b) => a.prio - b.prio);

  // 3. Detail pages, capped and throttled.
  let consecutiveFail = 0;
  for (const { r } of queue.slice(0, maxDetails)) {
    try {
      let d = parseDetail(await session.detail(r.detailUrl));
      if (!d.itemCount) {
        await delay(10000);
        await session.reset();
        d = parseDetail(await session.detail(r.detailUrl));
      }
      if (!d.itemCount) throw new Error('empty detail page');
      consecutiveFail = 0;
      const addr = countyName === 'Burlington'
        ? splitListingAddress(d.addressLines || d.fullAddress, countyName, d.description)
        : splitListingAddress(d.fullAddress);
      Object.assign(r, {
        courtCase: d.courtCase || r.courtCase || '',
        street: addr.street || r.street, city: addr.city || r.city, zip: addr.zip || r.zip,
        upset: d.upset || r.upset || null, attorney: d.attorney || r.attorney || '', parcel: d.parcel || r.parcel || '',
        currentStatus: d.currentStatus, currentStatusDate: d.currentStatusDate,
        statusHistory: d.statusHistory, detailFetchedAt: new Date().toISOString()
      });
      summary.fetched++;
    } catch (e) {
      summary.failed++;
      if (++consecutiveFail >= 3) { summary.stoppedEarly = true; log('  🛑 CivilView stopped serving detail pages; resuming next run'); break; }
    }
    await delay(delayMs);
  }
  summary.pending = Math.max(0, queue.length - summary.fetched);
  summary.tracked = Object.keys(recs).length;

  store.lastScan = now;
  store.lastSummary = summary;
  await writeStore(file, store);
  log(`  📜 ${countyName} sheriff outcomes: ${summary.tracked} tracked, ${summary.dropped} newly off the open list, ${summary.interesting}/${summary.soldRows} sold/cancelled rows matched, ${summary.fetched} detail pages read, ${summary.pending} still queued`);
  return summary;
}

// Records that are off the open list, each with its outcome and matched Pipeline case.
function resolveOutcomes(store, cases, logProperties) {
  const index = buildInterestIndex(cases, logProperties);
  const out = [];
  for (const r of Object.values((store && store.records) || {})) {
    if (r.onOpenList) continue;
    // Found on the Sold\Cancelled list by address but its detail page is still
    // queued: no status yet, so no tag until a batch reads it.
    if (!r.detailFetchedAt && !r.currentStatus && !(r.statusHistory && r.statusHistory.length)) continue;
    const c = index.caseFor(r);
    const outcome = classifyOutcome(r, c && c.courtCaseActions, c);
    out.push({
      sheriffNumber: r.sheriffNumber,
      address: [r.street, r.city].filter(Boolean).join(', '),
      street: r.street || '', city: r.city || '',
      courtCase: r.courtCase || '', salesDate: r.salesDate || '',
      plaintiff: r.plaintiff || '', defendant: r.defendant || '', upset: r.upset || null,
      detailUrl: r.detailUrl || r.openDetailUrl || '',
      currentStatus: r.currentStatus || '', currentStatusDate: r.currentStatusDate || '',
      statusHistory: r.statusHistory || [],
      droppedAt: r.droppedAt || null, detailFetchedAt: r.detailFetchedAt || null,
      instrumentNumber: c ? String(c.instrumentNumber) : null,
      outcome
    });
  }
  return out.sort((a, b) => a.outcome.rank - b.outcome.rank);
}

module.exports = {
  OUTCOMES, classifyOutcome, statusKind, parseSoldList, parseDetail,
  scanSheriffOutcomes, resolveOutcomes, readStore, splitListingAddress
};
