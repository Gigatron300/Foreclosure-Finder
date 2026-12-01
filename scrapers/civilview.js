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

function parseAddress(fullAddress, defaultState = 'NJ') {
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
  const addr = parseAddress(listing.address, county.state);
  return {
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
    detailUrl: listing.url
  };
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
        const addr = parseAddress(data.address || listing.address, county.state);
        
        properties.push({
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
          detailUrl: listing.url
        });
        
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

module.exports = { scrapeCounty, parseAddress };
