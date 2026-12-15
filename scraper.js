const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const fs = require('fs').promises;
const path = require('path');
const CONFIG = require('./config');
const { scrapeCounty, applyBurlingtonTown } = require('./scrapers/civilview');
const phillySheriff = require('./scrapers/philly-sheriff');

// Camden's CivilView appears to fingerprint headless Chrome — fresh cookies
// + 5min cooldown didn't unstick the detail-page block, but the same code
// path works for Montgomery on the same IP. Stealth masks the usual
// headless tells (navigator.webdriver, WebGL vendor, missing plugins, etc.)
// to see whether the wall is fingerprint-based rather than IP rate limit.
puppeteer.use(StealthPlugin());

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function runScraper() {
  console.log('🏠 Foreclosure Property Scraper');
  console.log('================================');
  console.log(`Started at: ${new Date().toLocaleString()}`);
  
  await fs.mkdir(CONFIG.outputDir, { recursive: true });
  
  const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || null;
  console.log(`Using Chrome at: ${executablePath || 'Puppeteer default'}`);
  
  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      // --single-process / --no-zygote were memory savers for the 512MB instance;
      // they make Chromium less stable, so they're dropped on the 2GB instance.
      '--js-flags=--max-old-space-size=512',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-sync',
      '--disable-translate',
      '--hide-scrollbars',
      '--metrics-recording-only',
      '--mute-audio',
      '--no-first-run',
      '--safebrowsing-disable-auto-update'
    ]
  });
  
  let allProperties = [];
  const sourceCounts = {};

  // Load prior run up front so we can both (a) tell counties which listings
  // they already have detail data for (Camden skips those to stay under its
  // per-IP daily budget), and (b) restore prior detail-page fields after the
  // scrape if a listing fell back this time.
  const outputPath = path.join(CONFIG.outputDir, CONFIG.outputFile);
  const existingByPropertyId = new Map();
  try {
    const prev = JSON.parse(await fs.readFile(outputPath, 'utf8'));
    for (const p of (prev.properties || [])) {
      if (p.propertyId) existingByPropertyId.set(p.propertyId, p);
    }
  } catch (e) { /* no previous file — fresh run */ }

  try {
    for (let i = 0; i < CONFIG.counties.length; i++) {
      const county = CONFIG.counties[i];

      if (i > 0) {
        console.log(`\n⏸ Pausing ${CONFIG.countyPause / 1000}s before next county...`);
        await delay(CONFIG.countyPause);
      }

      // Only skip detail fetches for listings whose prior record was actually
      // enriched. A listing that landed as a fallback yesterday (status
      // 'Unknown', no debt) gets retried today — otherwise it'd stay
      // un-enriched forever.
      const existingPropertyIds = new Set(
        [...existingByPropertyId.entries()]
          .filter(([id, p]) => id.startsWith(`CV-${county.name}-`) && p.status !== 'Unknown' && p.debtAmount > 0)
          .map(([id]) => id)
      );
      const properties = await scrapeCounty(browser, county, { existingPropertyIds });
      allProperties = allProperties.concat(properties);
      sourceCounts[county.name] = properties.length;
    }

    // Philadelphia: the Sheriff's own lists (plain pages, no browser).
    const phillyRows = await phillySheriff.rowsForScrape(
      path.join(CONFIG.outputDir, 'philadelphia-sheriff.json'),
      [...existingByPropertyId.values()].filter(p => p.county === 'Philadelphia'));
    allProperties = allProperties.concat(phillyRows);
    sourceCounts.Philadelphia = phillyRows.length;

    let preservedCount = 0;
    for (const prop of allProperties) {
      const existing = existingByPropertyId.get(prop.propertyId);
      if (!existing) continue;

      if (prop.status === 'Unknown') {
        // Detail-page fetch failed; preserve everything we already knew.
        if (existing.debtAmount > 0) prop.debtAmount = existing.debtAmount;
        prop.courtCase = prop.courtCase || existing.courtCase || '';
        prop.attorney = prop.attorney || existing.attorney || '';
        prop.attorneyPhone = prop.attorneyPhone || existing.attorneyPhone || '';
        prop.parcelNumber = prop.parcelNumber || existing.parcelNumber || '';
        prop.description = prop.description || existing.description || '';
        if ((!prop.statusHistory || prop.statusHistory.length === 0) && existing.statusHistory?.length) {
          prop.statusHistory = existing.statusHistory;
        }
        if (existing.status && existing.status !== 'Unknown') prop.status = existing.status;
        preservedCount++;
      } else if (prop.debtAmount === 0 && existing.debtAmount > 0) {
        // Detail page loaded but debt label/value was empty this time.
        prop.debtAmount = existing.debtAmount;
        preservedCount++;
      }
    }
    // Burlington: the legal municipality is read from the notice text, which a
    // skipped detail fetch only gets back in the merge above.
    allProperties.forEach(applyBurlingtonTown);
    if (preservedCount > 0) console.log(`🛡  Preserved fields from prior run for ${preservedCount} properties`);

    allProperties.sort((a, b) => a.debtAmount - b.debtAmount);

    await fs.writeFile(outputPath, JSON.stringify({
      lastUpdated: new Date().toISOString(),
      totalProperties: allProperties.length,
      sources: sourceCounts,
      properties: allProperties
    }, null, 2));
    
    console.log(`\n💾 Saved ${allProperties.length} properties`);
    console.log('\n📊 Summary:');
    Object.entries(sourceCounts).forEach(([county, count]) => {
      console.log(`   ${county}: ${count} properties`);
    });
    
  } catch (error) {
    console.error('Scraper error:', error);
  } finally {
    await browser.close();
  }
  
  console.log(`\nCompleted at: ${new Date().toLocaleString()}`);
  return allProperties;
}

module.exports = { runScraper, CONFIG };

if (require.main === module) {
  runScraper().catch(console.error);
}
