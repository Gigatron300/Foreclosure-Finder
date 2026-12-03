// CivilView scraper - works for any county using the CivilView platform

const CONFIG = require('../config');

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const parseDebtAmount = (text) => {
  if (!text) return 0;
  const cleaned = text.replace(/[$,]/g, '').trim();
  return parseFloat(cleaned) || 0;
};

// Runs in the page context. Pulled out so we can call it twice
// (initial extraction + retry after a session recovery).
function extractDetailDataInPage() {
  const getField = (label) => {
    const lower = label.toLowerCase();
    const items = document.querySelectorAll('.sale-detail-item');
    for (const item of items) {
      const l = item.querySelector('.sale-detail-label');
      const v = item.querySelector('.sale-detail-value');
      if (l && v && l.textContent.toLowerCase().includes(lower)) {
        // Addresses put the town on its own line ("27 OLIVIA WAY<br/>CHESTERFIELD NJ").
        // Keep that break so street and town are not glued together.
        if (lower === 'address') {
          const lines = v.innerHTML.split(/<br\s*\/?>/i)
            .map(part => { const d = document.createElement('div'); d.innerHTML = part; return d.textContent.trim().replace(/\s+/g, ' '); })
            .filter(Boolean);
          return lines.join('\n');
        }
        return v.textContent.trim().replace(/\s+/g, ' ');
      }
    }
    const tds = document.querySelectorAll('td');
    for (const td of tds) {
      if (td.textContent.toLowerCase().includes(lower)) {
        const next = td.nextElementSibling;
        if (next && next.tagName === 'TD') {
          return next.textContent.trim().replace(/\s+/g, ' ');
        }
      }
    }
    return '';
  };

  const getStatusHistory = () => {
    const history = [];
    document.querySelectorAll('table').forEach(table => {
      const header = table.querySelector('tr');
      if (header?.textContent.includes('Status') && header?.textContent.includes('Date')) {
        table.querySelectorAll('tr').forEach((row, i) => {
          if (i > 0) {
            const cells = row.querySelectorAll('td');
            if (cells.length >= 2) {
              history.push({ status: cells[0].textContent.trim(), date: cells[1].textContent.trim() });
            }
          }
        });
      }
    });
    return history;
  };

  const statusHistory = getStatusHistory();
  // The heading reads "Status History (Current Status:Bankruptcy - 10/2/2026)".
  // That is the real status: rows can be logged after it (an adjournment after a
  // bankruptcy or a cancellation), so the last history row is not reliable.
  const currentMatch = (document.body.innerText || '').match(/Current Status:\s*([^)\n]*?)\s*(?:-\s*\d{1,2}\/\d{1,2}\/\d{4})?\s*\)/i);
  const currentStatus = currentMatch ? currentMatch[1].trim() : '';

  const skipLabels = ['sheriff', 'date', 'attorney', 'plaintiff', 'defendant', 'address',
    'parcel', 'township', 'court case', 'description', 'phone', 'status', 'property note'];
  const findDebtFallback = () => {
    const items = document.querySelectorAll('.sale-detail-item');
    for (const item of items) {
      const l = item.querySelector('.sale-detail-label');
      const v = item.querySelector('.sale-detail-value');
      if (!l || !v) continue;
      const label = l.textContent.toLowerCase();
      if (skipLabels.some(s => label.includes(s))) continue;
      const val = v.textContent.trim();
      if (/\$[\d,]+/.test(val)) return val;
    }
    const tds = document.querySelectorAll('td');
    for (const td of tds) {
      const label = td.textContent.toLowerCase();
      if (skipLabels.some(s => label.includes(s))) continue;
      const next = td.nextElementSibling;
      if (!next || next.tagName !== 'TD') continue;
      const val = next.textContent.trim();
      if (/\$[\d,]+/.test(val)) return val;
    }
    return '';
  };

  const debt = getField('debt amount') || getField('approx') || getField('upset') || getField('judgment amount') || getField('amount') || findDebtFallback();

  const detailItemCount = document.querySelectorAll('.sale-detail-item').length;
  const tdCount = document.querySelectorAll('td').length;

  return {
    sheriff: getField('sheriff'),
    courtCase: getField('court case'),
    salesDate: getField('sales date'),
    plaintiff: getField('plaintiff'),
    defendant: getField('defendant'),
    address: getField('address'),
    debt,
    attorney: getField('attorney'),
    attorneyPhone: getField('attorney phone'),
    parcel: getField('parcel'),
    township: getField('township'),
    description: getField('description'),
    status: currentStatus || (statusHistory.length > 0 ? statusHistory[statusHistory.length - 1].status : 'Scheduled'),
    statusHistory,
    detailItemCount,
    tdCount
  };
}

// Both Camden and Montgomery detail pages are built from .sale-detail-item
// divs. Zero of them means we did NOT land on a real detail page — most likely
// CivilView bounced us to the search index because the session expired or the
// rate limit kicked in. Treat the evaluate output as untrusted in that case.
function isDetailPageEmpty(data) {
  return data.detailItemCount === 0;
}

// Known cities/townships for address parsing
const KNOWN_CITIES = [
  // NJ
  'CAMDEN', 'CHERRY HILL', 'VOORHEES', 'SICKLERVILLE', 'HADDONFIELD', 
  'BLACKWOOD', 'LINDENWOLD', 'GLOUCESTER', 'PENNSAUKEN', 'COLLINGSWOOD',
  'CLEMENTON', 'ATCO', 'BERLIN', 'MAGNOLIA', 'AUDUBON', 'RUNNEMEDE',
  'BELLMAWR', 'HADDON', 'WINSLOW', 'PINE HILL', 'GLENDORA', 'ERIAL',
  'WATERFORD', 'MERCHANTVILLE', 'LAWNSIDE', 'BARRINGTON', 'SOMERDALE',
  'OAKLYN', 'WOODLYNNE', 'STRATFORD', 'LAUREL SPRINGS', 'CHESILHURST',
  'MOUNT EPHRAIM', 'BROOKLAWN', 'HADDON HEIGHTS', 'HADDON TOWNSHIP',
  'GLOUCESTER CITY', 'GLOUCESTER TWP', 'WINSLOW TOWNSHIP', 'HAMMONTON',
  // PA - Montgomery County
  'NORRISTOWN', 'KING OF PRUSSIA', 'LANSDALE', 'POTTSTOWN', 'AMBLER',
  'CONSHOHOCKEN', 'JENKINTOWN', 'HATBORO', 'COLLEGEVILLE', 'ROYERSFORD',
  'TRAPPE', 'SCHWENKSVILLE', 'PENNSBURG', 'SOUDERTON', 'TELFORD', 
  'HATFIELD', 'NORTH WALES', 'ABINGTON', 'CHELTENHAM', 'UPPER MERION',
  'LOWER MERION', 'UPPER DUBLIN', 'HORSHAM', 'WILLOW GROVE', 'BLUE BELL',
  'LIMERICK', 'LIMERICK TOWNSHIP', 'PERKIOMEN TOWNSHIP', 'SPRINGFIELD',
  'ARDMORE', 'BRYN MAWR', 'GLADWYNE', 'ELKINS PARK', 'GLENSIDE',
  'BRIDGEPORT', 'EAST NORRITON', 'WEST NORRITON', 'PLYMOUTH MEETING',
  'WHITEMARSH', 'FLOURTOWN', 'FORT WASHINGTON', 'DRESHER', 'MAPLE GLEN',
  'HARLEYSVILLE', 'SKIPPACK', 'WORCESTER', 'FRANCONIA', 'SALFORD',
  'LOWER SALFORD', 'UPPER SALFORD', 'MARLBOROUGH', 'GREEN LANE',
  'RED HILL', 'EAST GREENVILLE', 'UPPER HANOVER', 'LOWER FREDERICK',
  'UPPER FREDERICK', 'NEW HANOVER', 'DOUGLASS', 'UPPER POTTSGROVE',
  'LOWER POTTSGROVE', 'WEST POTTSGROVE', 'LOWER PROVIDENCE', 
  'UPPER PROVIDENCE', 'TOWAMENCIN', 'MONTGOMERY', 'UPPER GWYNEDD',
  'LOWER GWYNEDD', 'WHITPAIN', 'UPPER MORELAND', 'LOWER MORELAND',
  'ABINGTON TOWNSHIP', 'BRYN ATHYN', 'ROCKLEDGE', 'WEST CONSHOHOCKEN'
];

// ============================================================
// Burlington County
// ------------------------------------------------------------
// Addresses arrive as "STREET<br>TOWN NJ ZIP" on the detail page and as one
// run of text on the listing page ("27 OLIVIA WAY CHESTERFIELD NJ 08515"),
// sometimes with extras ("... TOWNSHIP OF EVESHAM, NEW JERSEY 08053 WITH
// MAILING ADDRESS OF ... MARLTON (EVESHAM TWP) NJ 08053"). The town written is
// often the USPS mailing name (MARLTON), so the legal municipality is taken
// from the notice text instead: "LOCATED IN THE TOWNSHIP OF EVESHAM".
// ============================================================
const BURLINGTON_MUNICIPALITIES = [
  'BASS RIVER TWP', 'BEVERLY CITY', 'BORDENTOWN CITY', 'BORDENTOWN TWP', 'BURLINGTON CITY',
  'BURLINGTON TWP', 'CHESTERFIELD TWP', 'CINNAMINSON TWP', 'DELANCO TWP', 'DELRAN TWP',
  'EASTAMPTON TWP', 'EDGEWATER PARK TWP', 'EVESHAM TWP', 'FIELDSBORO BORO', 'FLORENCE TWP',
  'HAINESPORT TWP', 'LUMBERTON TWP', 'MANSFIELD TWP', 'MAPLE SHADE TWP', 'MEDFORD TWP',
  'MEDFORD LAKES BORO', 'MOORESTOWN TWP', 'MOUNT HOLLY TWP', 'MOUNT LAUREL TWP',
  'NEW HANOVER TWP', 'NORTH HANOVER TWP', 'PALMYRA BORO', 'PEMBERTON BORO', 'PEMBERTON TWP',
  'RIVERSIDE TWP', 'RIVERTON BORO', 'SHAMONG TWP', 'SOUTHAMPTON TWP', 'SPRINGFIELD TWP',
  'TABERNACLE TWP', 'WASHINGTON TWP', 'WESTAMPTON TWP', 'WILLINGBORO TWP', 'WOODLAND TWP',
  'WRIGHTSTOWN BORO'
];
// Place names that appear as the town in Burlington addresses: municipalities
// (bare or with their title) plus USPS mailing names.
const BURLINGTON_PLACES = [
  ...BURLINGTON_MUNICIPALITIES,
  ...BURLINGTON_MUNICIPALITIES.map(m => m.replace(/ (TWP|BORO|CITY)$/, '')),
  ...BURLINGTON_MUNICIPALITIES.map(m => m.replace(/ TWP$/, ' TOWNSHIP').replace(/ BORO$/, ' BOROUGH')),
  'MT LAUREL', 'MT. LAUREL', 'MT HOLLY', 'MT. HOLLY', 'MARLTON', 'BROWNS MILLS', 'VINCENTOWN',
  'ROEBLING', 'NEW GRETNA', 'CHATSWORTH', 'CROSSWICKS', 'COLUMBUS', 'COOKSTOWN', 'JOBSTOWN',
  'JULIUSTOWN', 'INDIAN MILLS', 'NEW EGYPT', 'BEVERLY', 'LEISURETOWN', 'JOINT BASE MDL',
  'FORT DIX', 'MCGUIRE AFB', 'SOUTHAMPTON', 'HAINESPORT', 'LUMBERTON', 'PEMBERTON'
].filter((v, i, a) => v && a.indexOf(v) === i).sort((a, b) => b.length - a.length);

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// "TOWNSHIP OF EVESHAM" / "Evesham Township" / "MT. LAUREL" -> "EVESHAM TWP" (Clerk style), or ''.
function burlingtonMunicipality(name) {
  const n = String(name || '').toUpperCase().replace(/\./g, ' ').replace(/\s+/g, ' ').trim();
  if (!n) return '';
  let m = n.match(/^(TOWNSHIP|BOROUGH|CITY|TOWN) OF (?:THE )?(.+)$/);
  const title = m ? { TOWNSHIP: 'TWP', BOROUGH: 'BORO', CITY: 'CITY', TOWN: 'TWP' }[m[1]] : '';
  const base = (m ? m[2] : n).replace(/\b(TOWNSHIP|TWP)$/, '').replace(/\b(BOROUGH|BORO)$/, '').replace(/\bCITY$/, '').trim()
    .replace(/^MT\b/, 'MOUNT').replace(/^NO\b/, 'NORTH');
  const suffix = title || (/\b(TOWNSHIP|TWP)$/.test(n) ? 'TWP' : /\b(BOROUGH|BORO)$/.test(n) ? 'BORO' : /\bCITY$/.test(n) ? 'CITY' : '');
  if (suffix && BURLINGTON_MUNICIPALITIES.includes(`${base} ${suffix}`)) return `${base} ${suffix}`;
  // A bare name: only when exactly one municipality carries it.
  const hits = BURLINGTON_MUNICIPALITIES.filter(mu => mu.replace(/ (TWP|BORO|CITY)$/, '') === base);
  return hits.length === 1 ? hits[0] : '';
}

// The legal municipality for a Burlington listing, from the most reliable text first.
function burlingtonMunicipalityFor(prop) {
  const text = `${prop.description || ''} ${prop.rawAddress || ''}`.toUpperCase().replace(/\s+/g, ' ');
  const patterns = [
    /LOCATED IN THE ((?:TOWNSHIP|BOROUGH|CITY|TOWN) OF (?:THE )?[A-Z .'-]+?)\s*[,.;]/,
    /\b((?:TOWNSHIP|BOROUGH|CITY) OF [A-Z .'-]+?)\s*[,.;(]/,
    /\(([A-Z .'-]+ (?:TWP|TOWNSHIP|BORO|BOROUGH|CITY))\)/
  ];
  for (const re of patterns) {
    const m = text.match(re);
    const muni = m && burlingtonMunicipality(m[1]);
    if (muni) return muni;
  }
  const mailing = String(prop.mailingCity || prop.city || '').toUpperCase().replace(/\./g, '').replace(/\s+/g, ' ').trim();
  return burlingtonMunicipality(mailing) || BURLINGTON_MAILING_TO_MUNICIPALITY[mailing] || '';
}

// USPS mailing names inside exactly one municipality. Names that span several
// (MOUNT HOLLY, VINCENTOWN, COLUMBUS, COOKSTOWN, BURLINGTON, BORDENTOWN,
// PEMBERTON) stay as written until the notice text names the municipality.
const BURLINGTON_MAILING_TO_MUNICIPALITY = {
  'MARLTON': 'EVESHAM TWP', 'BROWNS MILLS': 'PEMBERTON TWP', 'ROEBLING': 'FLORENCE TWP',
  'NEW GRETNA': 'BASS RIVER TWP', 'CHATSWORTH': 'WOODLAND TWP', 'CROSSWICKS': 'CHESTERFIELD TWP',
  'JOBSTOWN': 'SPRINGFIELD TWP', 'JULIUSTOWN': 'SPRINGFIELD TWP', 'INDIAN MILLS': 'SHAMONG TWP',
  'MT LAUREL': 'MOUNT LAUREL TWP'
};

function parseBurlingtonAddress(fullAddress) {
  const raw = String(fullAddress || '');
  const zip = (raw.match(/\b(\d{5})(?:-\d{4})?\b(?![\s\S]*\b\d{5}\b)/) || [])[1] || (raw.match(/\b(\d{5})\b/) || [])[1] || '';
  // Drop the "WITH MAILING ADDRESS OF ..." / "A/K/A ..." tails; the first address is the
  // property. When the town and state only come after the A/K/A ("2 BROAD ST APT B A/K/A
  // 2-4 BROAD ST RIVERTON NJ"), keep the first street and borrow the town from the tail.
  const segments = raw.split(/\bWITH MAILING ADDRESS\b|\bA\/K\/A\b|\bAKA\b|\bIS ALSO KNOWN AS\b/i);
  let text = segments[0];
  if (segments.length > 1 && !/\b(NJ|NEW JERSEY)\b|\d{5}/i.test(text) && !text.includes('\n')) {
    const tail = parseBurlingtonAddress(segments.slice(1).join(' '));
    if (tail.city) {
      return { address: text.replace(/[\s,]+$/, '').trim(), city: tail.city, state: 'NJ', zipCode: zip || tail.zipCode };
    }
  }
  // "12 ALMOND AVENUE BROWNS MILLS (PEMBERTON TWP) NJ": the parenthesis names the
  // municipality (read later by burlingtonMunicipalityFor), not part of the street.
  text = text.replace(/\s*\([^)]*\)/g, ' ');
  let street = '', town = '';
  const lines = text.split('\n').map(s => s.trim()).filter(Boolean);
  if (lines.length > 1) {
    street = lines[0];
    town = lines.slice(1).join(' ');
  } else {
    text = text.replace(/\s+/g, ' ').trim();
    // Everything before the state / zip, then the town is whatever known place ends it.
    const pre = text.replace(/[,\s]*\b(NJ|N\.J\.|NEW JERSEY)\b[\s\S]*$/i, '').replace(/[,\s]*\d{5}(-\d{4})?\s*$/, '').trim();
    const upper = pre.toUpperCase();
    const titled = upper.match(/^(.*?)[,\s]+((?:TOWNSHIP|BOROUGH|CITY) OF [A-Z .'-]+)$/);
    if (titled) {
      street = pre.slice(0, titled[1].length);
      town = titled[2];
    } else if (pre.includes(',')) {
      street = pre.slice(0, pre.lastIndexOf(','));
      town = pre.slice(pre.lastIndexOf(',') + 1);
    } else {
      const place = BURLINGTON_PLACES.find(p => new RegExp(`${escapeRe(p)}$`).test(upper));
      if (place) {
        street = pre.slice(0, pre.length - place.length);
        town = place;
      } else {
        street = pre;
      }
    }
  }
  town = town.replace(/[,\s]*\b(NJ|N\.J\.|NEW JERSEY)\b[\s\S]*$/i, '').replace(/\d{5}(-\d{4})?/, '').replace(/[,\s]+$/, '').trim();
  street = street.replace(/[,\s]+$/, '').trim();
  return { address: street || raw.replace(/\s+/g, ' ').trim(), city: town.toUpperCase(), state: 'NJ', zipCode: zip };
}

// Final Burlington fields: city is the legal municipality (matches the Burlington
// Pipeline's town and the tax office); mailingCity keeps the USPS name for maps.
function applyBurlingtonTown(prop) {
  if (!prop || prop.county !== 'Burlington') return prop;
  if (prop.rawAddress) {
    const parsed = parseBurlingtonAddress(prop.rawAddress);
    prop.address = parsed.address;
    prop.mailingCity = parsed.city;
    if (parsed.zipCode) prop.zipCode = parsed.zipCode;
  }
  const muni = burlingtonMunicipalityFor(prop);
  prop.city = muni || prop.mailingCity || prop.city || '';
  prop.township = prop.city;
  return prop;
}

function parseAddress(fullAddress, defaultState = 'NJ', countyName = '') {
  if (countyName === 'Burlington') return parseBurlingtonAddress(fullAddress);
  if (!fullAddress) return { address: '', city: '', state: defaultState, zipCode: '' };

  // Normalize whitespace
  fullAddress = fullAddress.replace(/\s+/g, ' ').trim();
  
  // Extract zip code
  const zipMatch = fullAddress.match(/(\d{5})(-\d{4})?/);
  const zipCode = zipMatch ? zipMatch[1] : '';
  
  // Extract state
  const stateMatch = fullAddress.match(/\b(NJ|PA)\b/i);
  const state = stateMatch ? stateMatch[1].toUpperCase() : defaultState;
  
  let city = '';
  let address = fullAddress;
  
  // Handle A/K/A addresses
  if (fullAddress.includes('A/K/A')) {
    fullAddress = fullAddress.split('A/K/A')[0].trim();
    address = fullAddress;
  }
  
  // Try to find city - check for concatenated city names (no space before city)
  const upperAddress = fullAddress.toUpperCase();
  
  // Sort cities by length (longest first) to match "LOWER MERION" before "MERION"
  const sortedCities = [...KNOWN_CITIES].sort((a, b) => b.length - a.length);
  
  for (const knownCity of sortedCities) {
    // Look for the city name, possibly concatenated with previous word
    const cityRegex = new RegExp(`(.+?)\\s*${knownCity}`, 'i');
    const match = upperAddress.match(cityRegex);
    
    if (match) {
      city = knownCity;
      // Extract just the street address part
      address = fullAddress.substring(0, match[1].length).trim();
      
      // Clean up - remove trailing punctuation and extra spaces
      address = address.replace(/[,\s]+$/, '').trim();
      
      // If address ends with a word that looks like start of city name concatenated
      // e.g., "10 Fraley Street" from "10 Fraley StreetBridgeport"
      // Check if last word is incomplete (city was concatenated)
      const lastWord = address.split(' ').pop();
      if (lastWord && !lastWord.match(/^\d/) && lastWord.length > 2) {
        // Check if this might be a street type
        const streetTypes = ['STREET', 'ST', 'AVENUE', 'AVE', 'ROAD', 'RD', 'DRIVE', 'DR', 
                            'LANE', 'LN', 'COURT', 'CT', 'PLACE', 'PL', 'CIRCLE', 'CIR',
                            'BOULEVARD', 'BLVD', 'WAY', 'TERRACE', 'TER', 'PIKE', 'TRAIL'];
        const isStreetType = streetTypes.some(t => lastWord.toUpperCase() === t);
        if (!isStreetType) {
          // Last word might be partial - try to clean it
          // This handles cases like "StreetBridgeport" -> we already captured "Street"
        }
      }
      break;
    }
  }
  
  // If no city found via known cities, try to parse from format: "123 Main St, City, ST 12345"
  if (!city && fullAddress.includes(',')) {
    const parts = fullAddress.split(',');
    if (parts.length >= 2) {
      address = parts[0].trim();
      // Second part might be "City ST 12345" or just "City"
      const cityPart = parts[1].trim();
      const cityMatch = cityPart.match(/^([A-Za-z\s]+?)(?:\s+(?:NJ|PA)\s*\d{5})?$/i);
      if (cityMatch) {
        city = cityMatch[1].trim().toUpperCase();
      }
    }
  }
  
  // Remove state and zip from address if still present
  address = address.replace(/\s*(NJ|PA)\s*\d{5}(-\d{4})?\s*$/i, '').trim();
  address = address.replace(/,\s*$/, '').trim();
  
  return { address, city, state, zipCode };
}

// Creates a fresh Page in the default browser context. We deliberately avoid
// browser.createBrowserContext() because Render runs Chromium with
// --single-process (memory cap), and creating contexts under that flag
// crashes Chromium immediately with "Target closed".
async function createScraperPage(browser) {
  const page = await browser.newPage();
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
  await page.setViewport({ width: 1920, height: 1080 });
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const type = req.resourceType();
    if (type === 'image' || type === 'font' || type === 'media') {
      req.abort();
    } else {
      req.continue();
    }
  });
  return page;
}

// Wipe the cookie jar via CDP. Used in the recovery path to force Camden
// to issue a new session ID. Re-hitting the search URL alone keeps the
// same session, which stays in the bad bucket on the server.
async function clearBrowserCookies(page) {
  const client = await page.target().createCDPSession();
  try {
    await client.send('Network.clearBrowserCookies');
  } finally {
    await client.detach().catch(() => {});
  }
}

// Re-bind the (post-cookie-wipe) session to the county by hitting the
// search URL. CivilView's detail URLs need both a valid session ID AND a
// session that previously hit /Sales/SalesSearch?countyId=N — without
// the second, the server's detail handler throws and ASP.NET redirects
// us to /Home/Index?aspxerrorpath=/Sales/SaleDetails. Mirrors the wait
// sequence we use on initial load so the session is fully bound before
// we try details again.
async function reestablishCountySession(page, county) {
  await page.goto(county.searchUrl, { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForSelector('a[href*="SaleDetails"]', { timeout: 30000 });
  await delay(3000);
}

function buildFallbackProperty(listing, county, i) {
  const addr = parseAddress(listing.address, county.state, county.name);
  return applyBurlingtonTown({
    source: 'CivilView',
    propertyId: `CV-${county.name}-${listing.sheriff || i}`,
    sheriffNumber: listing.sheriff,
    courtCase: '',
    salesDate: listing.salesDate,
    plaintiff: listing.plaintiff,
    defendant: listing.defendant,
    address: addr.address || listing.address,
    city: addr.city,
    state: addr.state,
    zipCode: addr.zipCode,
    debtAmount: 0,
    attorney: '',
    attorneyPhone: '',
    parcelNumber: '',
    description: '',
    status: 'Unknown',
    statusHistory: [],
    county: county.name,
    township: listing.township || addr.city,
    detailUrl: listing.url,
    ...(county.name === 'Burlington' ? { rawAddress: listing.address } : {})
  });
}

// Main scraper function for a single county
async function scrapeCounty(browser, county, { existingPropertyIds = new Set() } = {}) {
  console.log(`\n🔍 Scraping ${county.name} County, ${county.state}...`);
  const properties = [];
  let page = await createScraperPage(browser);

  try {
    // Load search page
    console.log('  Loading listings...');
    await page.goto(county.searchUrl, { waitUntil: 'networkidle2', timeout: 90000 });
    await page.waitForSelector('a[href*="SaleDetails"]', { timeout: 30000 });
    await delay(3000);
    
    // Scroll to load all
    await page.evaluate(async () => {
      await new Promise((resolve) => {
        let totalHeight = 0;
        const distance = 500;
        const timer = setInterval(() => {
          window.scrollBy(0, distance);
          totalHeight += distance;
          if (totalHeight >= document.body.scrollHeight) {
            clearInterval(timer);
            resolve();
          }
        }, 100);
      });
    });
    await page.evaluate(() => window.scrollTo(0, 0));
    await delay(2000);
    
    // Get all listing links and basic data
    const listings = await page.evaluate(() => {
      const results = [];
      const tables = document.querySelectorAll('table');
      let dataTable = Array.from(tables).find(t => t.querySelectorAll('tr').length > 5);
      if (!dataTable) return results;
      
      const rows = dataTable.querySelectorAll('tr');
      const headers = Array.from(rows[0].querySelectorAll('td, th')).map(h => h.textContent.trim().toLowerCase());
      
      const col = {
        sheriff: headers.findIndex(h => h.includes('sheriff')),
        township: headers.findIndex(h => h.includes('township')),
        salesDate: headers.findIndex(h => h.includes('sales') && h.includes('date')),
        plaintiff: headers.findIndex(h => h.includes('plaintiff')),
        defendant: headers.findIndex(h => h.includes('defendant')),
        address: headers.findIndex(h => h.includes('address'))
      };
      
      for (let i = 1; i < rows.length; i++) {
        const cells = rows[i].querySelectorAll('td');
        const link = rows[i].querySelector('a[href*="SaleDetails"]');
        if (link && cells.length >= 5) {
          results.push({
            url: link.href,
            sheriff: col.sheriff >= 0 ? cells[col.sheriff]?.textContent?.trim() : '',
            township: col.township >= 0 ? cells[col.township]?.textContent?.trim() : '',
            salesDate: col.salesDate >= 0 ? cells[col.salesDate]?.textContent?.trim() : '',
            plaintiff: col.plaintiff >= 0 ? cells[col.plaintiff]?.textContent?.trim() : '',
            defendant: col.defendant >= 0 ? cells[col.defendant]?.textContent?.trim() : '',
            address: col.address >= 0 ? cells[col.address]?.textContent?.trim() : ''
          });
        }
      }
      return results;
    });
    
    console.log(`  Found ${listings.length} properties`);

    let consecutiveEmpty = 0;
    let aborted = false;
    let detailFetchCount = 0;
    let skippedCount = 0;

    // Scrape each detail page
    for (let i = 0; i < listings.length; i++) {
      const listing = listings[i];

      // Skip detail fetches for listings we already have data for (Camden
      // only — see config.js). The merge in scraper.js restores the prior
      // detail-page fields onto the fallback row we push here, so the user
      // sees no difference except on listings new to today's listing page.
      const expectedPropertyId = `CV-${county.name}-${listing.sheriff || i}`;
      if (county.skipKnownDetailFetches && existingPropertyIds.has(expectedPropertyId)) {
        properties.push(buildFallbackProperty(listing, county, i));
        skippedCount++;
        continue;
      }

      if (detailFetchCount > 0 && detailFetchCount % CONFIG.batchSize === 0 && !aborted) {
        console.log(`  ⏸ Batch pause...`);
        await delay(CONFIG.batchPause);
      }
      detailFetchCount++;

      try {
        // Once a county is aborted we stop hitting detail pages but still
        // record fallback rows so scraper.js's prior-run merge can carry
        // forward yesterday's debt / parcel / etc. for those listings.
        if (aborted) throw new Error('county aborted; skipping detail fetch');

        await page.goto(listing.url, { waitUntil: 'networkidle2', timeout: CONFIG.pageTimeout });
        await delay(500);

        let data = await page.evaluate(extractDetailDataInPage);

        // CivilView's detail handler throws server-side after some N requests
        // in the same session — ASP.NET redirects us to
        // /Home/Index?aspxerrorpath=/Sales/SaleDetails (no .sale-detail-item
        // divs, so isDetailPageEmpty fires). Re-hitting search on the same
        // session doesn't recover because the session ID is still in the bad
        // bucket on the server. Recovery: wipe cookies (new session ID),
        // re-hit search to bind the new session to Camden, then retry detail.
        // If the budget is per-IP rather than per-session this won't help and
        // we'll wall immediately again — diagnostics will tell us.
        if (isDetailPageEmpty(data)) {
          consecutiveEmpty++;
          const landedUrl = page.url();
          const landedTitle = await page.title().catch(() => '');

          let backoffSec;
          if (consecutiveEmpty === 1) backoffSec = 10;
          else if (consecutiveEmpty === 2) backoffSec = 30;
          else if (consecutiveEmpty === 3) backoffSec = 90;
          else {
            console.log(`  🛑 ${consecutiveEmpty} consecutive empty pages — aborting ${county.name}, remaining listings will fall back to listing-page data`);
            aborted = true;
            throw new Error('CivilView blocking detail requests; giving up on county');
          }

          console.log(`    ⚠️  Empty detail #${consecutiveEmpty} for ${listing.sheriff || i + 1} — landed at ${landedUrl} (title: "${landedTitle}"), wiping cookies + new session, waiting ${backoffSec}s`);
          await clearBrowserCookies(page);
          await reestablishCountySession(page, county);
          await delay(backoffSec * 1000);

          await page.goto(listing.url, { waitUntil: 'networkidle2', timeout: CONFIG.pageTimeout });
          await delay(500);
          data = await page.evaluate(extractDetailDataInPage);

          if (isDetailPageEmpty(data)) {
            throw new Error('Detail page still empty after session refresh');
          }
        }

        consecutiveEmpty = 0;
        const addr = parseAddress(data.address || listing.address, county.state, county.name);
        
        properties.push(applyBurlingtonTown({
          source: 'CivilView',
          propertyId: `CV-${county.name}-${data.sheriff || listing.sheriff || i}`,
          sheriffNumber: data.sheriff || listing.sheriff,
          courtCase: data.courtCase,
          salesDate: data.salesDate || listing.salesDate,
          plaintiff: data.plaintiff || listing.plaintiff,
          defendant: data.defendant || listing.defendant,
          address: addr.address || data.address || listing.address,
          city: addr.city,
          state: addr.state,
          zipCode: addr.zipCode,
          debtAmount: parseDebtAmount(data.debt),
          attorney: data.attorney,
          attorneyPhone: data.attorneyPhone,
          parcelNumber: data.parcel,
          description: data.description,
          status: data.status,
          statusHistory: data.statusHistory,
          county: county.name,
          township: data.township || listing.township || addr.city,
          detailUrl: listing.url,
          ...(county.name === 'Burlington' ? { rawAddress: data.address || listing.address } : {})
        }));
        
        const debt = parseDebtAmount(data.debt);
        console.log(`  ${i + 1}/${listings.length} ✓ ${addr.address || 'Property'} - ${debt > 0 ? '$' + debt.toLocaleString() : 'N/A'}`);
        
      } catch (err) {
        const fallback = buildFallbackProperty(listing, county, i);
        properties.push(fallback);
        console.log(`  ${i + 1}/${listings.length} ~ ${fallback.address || listing.sheriff} (fallback)`);
      }
    }

    if (skippedCount > 0) {
      console.log(`  ⏭  Skipped ${skippedCount} detail fetches for listings already in prior run (under-budget mode)`);
    }
  } catch (error) {
    console.error(`  Error: ${error.message}`);
  } finally {
    try { await page.close(); } catch (e) { /* swallow */ }
  }

  console.log(`  ✅ ${county.name}: ${properties.length} properties`);
  return properties;
}

module.exports = { scrapeCounty, parseAddress, applyBurlingtonTown, parseBurlingtonAddress, burlingtonMunicipality };
