// Philadelphia Sheriff's sale lists (phillysheriff.com).
//
// Two public pages, one plain HTTP request each (no browser, no captcha):
//   /mortgage/     mortgage foreclosure auctions
//   /foreclosure/  tax delinquent auctions
// Each row: sheriff ID, Book/Writ, OPA (assessment) number, street + zip,
// sale type, sale status (Postponed, ...) and sale date. The auctions
// themselves run on Bid4Assets.
//
// Every listing ever seen is kept in data/philadelphia-sheriff.json with the
// days its status or sale date changed, so a listing that leaves the list keeps
// its history ("Off sale list"). The ones still listed go into properties.json
// with the other counties' sheriff sales, filled in from the city's property
// data (owner, market value) by OPA number.

const { carto, sqlQuote } = require('./philly-pipeline');

const PAGES = [
  { type: 'mortgage', label: 'Mortgage foreclosure', url: 'https://phillysheriff.com/mortgage/' },
  { type: 'tax', label: 'Tax delinquent', url: 'https://phillysheriff.com/foreclosure/' }
];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const OPA_REFRESH_DAYS = 30;

function decode(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&#0?39;|&#8217;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

// "2027-01-05" -> "1/5/2027", the way the CivilView counties write sale dates.
function usDate(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${+m[2]}/${+m[3]}/${m[1]}` : String(iso || '');
}

function today() {
  return usDate(new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }));
}

// The page's table (the page repeats it for small screens; rows are de-duplicated by ID).
function parseList(html, page) {
  const out = new Map();
  for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const c = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(m => decode(m[1]));
    if (c.length < 7 || !/^\d+$/.test(c[0])) continue;
    const [id, bookWrit, opa, street, saleType, status, saleDate] = c;
    const m = street.match(/^(.*?),?\s*(\d{5})$/);
    out.set(id, {
      propertyId: `PHL-${page.type === 'tax' ? 'T' : 'M'}-${id}`,
      sheriffNumber: id,
      bookWrit,
      parcelNumber: opa.replace(/\D/g, ''),
      address: (m ? m[1] : street).trim(),
      zipCode: m ? m[2] : '',
      saleKind: page.type,
      saleType: page.label,
      siteSaleType: saleType,
      status: status || 'Listed',
      salesDate: usDate(saleDate),
      detailUrl: page.url
    });
  }
  return [...out.values()];
}

async function fetchPage(page) {
  const resp = await fetch(page.url, { headers: { 'User-Agent': UA, Accept: 'text/html' } });
  if (!resp.ok) throw new Error(`${page.url} returned HTTP ${resp.status}`);
  const rows = parseList(await resp.text(), page);
  if (!rows.length) throw new Error(`${page.url}: no sale rows found (page layout changed?)`);
  return rows;
}

// City facts for listings by OPA number, refreshed monthly.
async function fillFromOpa(records, { force = false } = {}) {
  const due = records.filter(r => r.parcelNumber && (force || !r.opaAt || Date.now() - Date.parse(r.opaAt) > OPA_REFRESH_DAYS * 86400000));
  const parcels = [...new Set(due.map(r => r.parcelNumber))];
  const byParcel = {};
  for (let i = 0; i < parcels.length; i += 150) {
    const chunk = parcels.slice(i, i + 150);
    const rows = await carto(`SELECT parcel_number, owner_1, owner_2, market_value, total_livable_area, number_of_bedrooms,
      number_of_bathrooms, year_built, building_code_description, category_code_description, sale_price, sale_date,
      ST_Y(the_geom) AS lat, ST_X(the_geom) AS lng
      FROM opa_properties_public WHERE parcel_number IN (${chunk.map(sqlQuote).join(',')})`);
    for (const r of rows) byParcel[r.parcel_number] = r;
  }
  const now = new Date().toISOString();
  for (const r of due) {
    const o = byParcel[r.parcelNumber];
    r.opaAt = now;
    if (!o) continue;
    r.owner = [o.owner_1, o.owner_2].filter(Boolean).join(' & ');
    r.marketValue = Number(o.market_value) || null;
    r.livableArea = Number(o.total_livable_area) || null;
    r.beds = Number(o.number_of_bedrooms) || null;
    r.baths = Number(o.number_of_bathrooms) || null;
    r.yearBuilt = Number(o.year_built) || null;
    r.building = o.building_code_description || o.category_code_description || '';
    r.lastSalePrice = Number(o.sale_price) || null;
    r.lastSaleDate = o.sale_date ? String(o.sale_date).slice(0, 10) : '';
    if (o.lat && o.lng) { r.lat = Number(o.lat); r.lng = Number(o.lng); }
  }
}

// Merges today's rows into the store: new listings, status / sale date changes
// (each a history row), and listings that left the list.
function merge(store, rows, fetchedKinds) {
  const day = today();
  const now = new Date().toISOString();
  const seen = new Set();
  store.listings = store.listings || {};
  for (const row of rows) {
    seen.add(row.propertyId);
    const prev = store.listings[row.propertyId];
    const label = `${row.status} · sale ${row.salesDate}`;
    if (!prev) {
      store.listings[row.propertyId] = { ...row, onList: true, firstSeen: now, lastSeen: now, statusHistory: [{ date: day, status: label }] };
      continue;
    }
    const changed = prev.status !== row.status || prev.salesDate !== row.salesDate || !prev.onList;
    Object.assign(prev, row, { onList: true, lastSeen: now });
    prev.statusHistory = prev.statusHistory || [];
    if (changed) prev.statusHistory.push({ date: day, status: label });
  }
  // Only a list that was read today can say a listing is gone.
  for (const rec of Object.values(store.listings)) {
    if (!rec.onList || seen.has(rec.propertyId) || !fetchedKinds.has(rec.saleKind)) continue;
    rec.onList = false;
    rec.offListSince = now;
    (rec.statusHistory = rec.statusHistory || []).push({ date: day, status: 'Off the sheriff sale list' });
  }
  store.lastFetched = now;
  return store;
}

// One properties.json row (the Sheriff Sales tab's shape).
function toProperty(r) {
  return {
    source: 'Philadelphia Sheriff',
    propertyId: r.propertyId,
    sheriffNumber: r.sheriffNumber,
    courtCase: '',
    bookWrit: r.bookWrit,
    salesDate: r.salesDate,
    plaintiff: '',
    defendant: r.owner || '',
    owner: r.owner || '',
    address: r.address,
    city: 'Philadelphia',
    state: 'PA',
    zipCode: r.zipCode,
    debtAmount: 0,
    attorney: '',
    attorneyPhone: '',
    parcelNumber: r.parcelNumber,
    description: [r.building, r.livableArea && `${r.livableArea.toLocaleString()} sq ft`, r.beds && `${r.beds} bd`, r.yearBuilt && `built ${r.yearBuilt}`].filter(Boolean).join(' · '),
    status: r.status,
    statusHistory: r.statusHistory || [],
    county: 'Philadelphia',
    saleKind: r.saleKind,
    saleType: r.saleType,
    siteSaleType: r.siteSaleType || '',
    marketValue: r.marketValue || null,
    lastSalePrice: r.lastSalePrice || null,
    lastSaleDate: r.lastSaleDate || '',
    lat: r.lat || null,
    lng: r.lng || null,
    detailUrl: r.detailUrl
  };
}

// Reads both lists, updates the store and returns the listings still on sale as
// properties.json rows. Throws only if neither list could be read.
async function refresh(store) {
  const rows = [];
  const fetchedKinds = new Set();
  const errors = [];
  for (const page of PAGES) {
    try {
      rows.push(...await fetchPage(page));
      fetchedKinds.add(page.type);
    } catch (e) {
      errors.push(e.message);
    }
  }
  if (!fetchedKinds.size) throw new Error('Philadelphia sheriff lists: ' + errors.join('; '));
  merge(store, rows, fetchedKinds);
  try { await fillFromOpa(Object.values(store.listings).filter(r => r.onList)); }
  catch (e) { errors.push('city property data: ' + e.message); }
  store.lastErrors = errors;
  const properties = Object.values(store.listings).filter(r => r.onList).map(toProperty);
  return { store, properties, errors };
}

const fsp = require('fs').promises;
const path = require('path');

async function readStore(file) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch (e) { return { listings: {} }; }
}
async function writeStore(file, store) {
  const tmp = file + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(store));
  await fsp.rename(tmp, file);
}

// For the nightly sheriff scrape: today's Philadelphia rows, or, if neither list
// could be read, the rows from the last good run (prevRows) so nothing disappears.
async function rowsForScrape(storeFile, prevRows = []) {
  const store = await readStore(storeFile);
  try {
    const { properties, errors } = await refresh(store);
    await writeStore(storeFile, store);
    if (errors.length) console.warn('  Philadelphia sheriff:', errors.join('; '));
    console.log(`  Philadelphia sheriff: ${properties.length} listings`);
    return properties;
  } catch (e) {
    console.warn('  Philadelphia sheriff lists not read, keeping the last ones:', e.message);
    return prevRows;
  }
}

// Philadelphia only, between nightly scrapes: swaps the Philadelphia rows in
// properties.json for today's. The caller makes sure no full scrape is running.
async function refreshPropertiesFile(dataFile, storeFile) {
  let data;
  try { data = JSON.parse(await fsp.readFile(dataFile, 'utf8')); } catch (e) { data = { properties: [], sources: {} }; }
  const others = (data.properties || []).filter(p => p.county !== 'Philadelphia');
  const prev = (data.properties || []).filter(p => p.county === 'Philadelphia');
  const rows = await rowsForScrape(storeFile, prev);
  data.properties = others.concat(rows);
  data.totalProperties = data.properties.length;
  data.sources = Object.assign({}, data.sources, { Philadelphia: rows.length });
  data.lastUpdated = data.lastUpdated || new Date().toISOString();
  const tmp = dataFile + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2));
  await fsp.rename(tmp, dataFile);
  return rows.length;
}

module.exports = { PAGES, parseList, merge, toProperty, refresh, usDate, fillFromOpa, readStore, rowsForScrape, refreshPropertiesFile };
