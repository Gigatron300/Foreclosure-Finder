require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs').promises;
const crypto = require('crypto');
const { runScraper, CONFIG } = require('./scraper');
const { runPipelineScraper, OUTPUT_FILE: PIPELINE_FILE } = require('./pipeline-scraper');
const { buildUpdatedMontcoWorkbook } = require('./scrapers/montco-excel-export');
const {
  matchParcelByAddress, applyParcelMatch, lookupParcelById, repairHybridLocation
} = require('./scrapers/montco-parcel-match');
const { estimatePayoff, isClosedCase } = require('./scrapers/payoff-estimate');
const montcoRecorder = require('./scrapers/montco-recorder');
const { normalizePostalCities } = require('./scrapers/montco-postal-audit');
const montcoCoords = require('./scrapers/montco-coords');
const { parseCSV: parseMontcoCourtCSV } = require('./scrapers/montco-courts');
const { defendantKey, ownerDefendantKey } = require('./scrapers/defendant-key');
const camdenCoords = require('./scrapers/camden-coords');
const recorderParcelKey = montcoRecorder.parcelKey;
const readRecorderCache = () => montcoRecorder.readCache();
const { parseCSVLine, parseCamdenCSV, parseBurlingtonCSV, enrichCamdenCases, scoreCamdenCase, classifyDefendant, classifyCourtCaseType, classifyPlaintiff } = require('./scrapers/camden-enrichment');
const { containsWholeWords, shouldSkipCourtSearchName } = require('./scrapers/search-skip-rules');
const {
  CamdenLogStore, STAGES: CAMDEN_LOG_STAGES, STAGE_NAMES: CAMDEN_LOG_STAGE_NAMES,
  blankProperty, applyPatch, addHistory: addCamdenLogHistory, cleanPct, cleanNumber, normalizeColumns,
  streetKey: camdenStreetKey, buildCaseMatcher, courtSummary, newId: camdenLogId, nextBottomRank,
  buildSheriffMatcher, syncSheriffListing, SIGNOFF_STAGES, signOffGate, REACH_METHODS,
  CONTACT_ROLES, cleanContact, JsonStore, STAGE_LAYOUTS
} = require('./scrapers/camden-log');
// Every custom column a property's values can belong to: the shared layout plus
// each table that has its own (Sheriff Sale, REO).
const allLogColumns = data => Object.values(STAGE_LAYOUTS).reduce((all, l) => all.concat(data[l.key] || []), data.columns || []);
const { importWorkbook: importCamdenWorkbook } = require('./scrapers/camden-log-import');
const sheriffOutcomes = require('./scrapers/sheriff-outcomes');
const { estimateValue, parseParcelText, dataWarning, METHOD_VERSION } = require('./scrapers/value-estimate');
const philly = require('./scrapers/philly-pipeline');
const phillySheriff = require('./scrapers/philly-sheriff');
const phillyMortgages = require('./scrapers/philly-mortgages');
// NOTE: nj-courts-status.js Puppeteer scraper removed - NJ Courts blocks datacenter IPs with CAPTCHA
// Court status is now checked via browser-based bookmarklet (court-status-bookmarklet.js)

const app = express();
const PORT = process.env.PORT || 3000;

const SITE_PASSWORD = process.env.SITE_PASSWORD;
if (!SITE_PASSWORD) {
  console.error('SITE_PASSWORD environment variable is required. Set it before starting the server.');
  process.exit(1);
}
// Optional second password that opens Sheriff Sales and the MontCo Pipeline but not Camden.
const PARTNER_PASSWORD = process.env.PARTNER_PASSWORD || '';
const STREETVIEW_MODE_PASSKEY = process.env.STREETVIEW_MODE_PASSKEY || '';

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.text({ limit: '10mb', type: 'text/csv' }));

const DATA_FILE = path.join(CONFIG.outputDir, CONFIG.outputFile);
// Every Philadelphia sheriff listing ever seen, with its status history (scrapers/philly-sheriff.js).
const PHILLY_SHERIFF_FILE = path.join(CONFIG.outputDir, 'philadelphia-sheriff.json');

// OPA number -> listing still on the Philadelphia sale lists (mortgage beats tax
// when a house is on both), and -> the latest listing that left them.
async function phillySheriffByParcel() {
  const store = await phillySheriff.readStore(PHILLY_SHERIFF_FILE);
  const on = new Map(), off = new Map();
  for (const r of Object.values(store.listings || {})) {
    if (!r.parcelNumber) continue;
    if (r.onList) {
      const prev = on.get(r.parcelNumber);
      if (!prev || (prev.saleKind === 'tax' && r.saleKind !== 'tax')) on.set(r.parcelNumber, r);
    } else {
      const prev = off.get(r.parcelNumber);
      if (!prev || String(r.offListSince) > String(prev.offListSince)) off.set(r.parcelNumber, r);
    }
  }
  return { on, off };
}
// Open mortgages and their amounts for every Philadelphia property (scrapers/philly-mortgages.js).
const PHILLY_MORTGAGES_FILE = path.join(CONFIG.outputDir, 'philadelphia-mortgages.json');

// The houses to look up, most important first: open docket cases (highest Equity
// est. first), then houses on the Sheriff's mortgage list, then the tax list.
async function phillyMortgageTargets() {
  const out = [];
  const data = await readJsonFileSafe(path.join(CONFIG.outputDir, 'philadelphia-pipeline.json'), null);
  const cases = ((data && data.cases) || []).filter(c => c.courtStatus !== 'CLOSED' && c.opa && c.opa.parcel);
  // Highest Equity est. first, the same figure the card shows (market value minus the
  // debt and the other open mortgages read so far); cases without one after those.
  let snap = null;
  try { snap = await phillyMortgages.snapshot(PHILLY_MORTGAGES_FILE); } catch (e) {}
  const equityOf = c => {
    const p = c.phl || {};
    const debt = p.judgmentAmount || p.complaintAmount || null;
    const mv = c.opa.marketValue || null;
    const m = snap ? phillyMortgages.summarize(snap, c.opa.parcel, { marketValue: mv, complaint: phillyComplaintOf(c) }) : null;
    if (m && m.equity != null && !p.judgmentAmount) return m.equity;
    return mv && debt ? mv - debt - ((m && m.otherOpenTotal) || 0) : null;
  };
  const ranked = cases.map(c => ({ c, e: equityOf(c) }));
  ranked.sort((a, b) => (a.e == null) - (b.e == null) || (b.e || 0) - (a.e || 0));
  for (const { c } of ranked) out.push({ parcel: String(c.opa.parcel) });
  // Then the Sheriff's lists (no debt known): mortgage list, then tax list, each by market value.
  const store = await phillySheriff.readStore(PHILLY_SHERIFF_FILE);
  const listed = Object.values(store.listings || {}).filter(r => r.onList && r.parcelNumber)
    .sort((a, b) => (b.marketValue || 0) - (a.marketValue || 0));
  for (const kind of ['mortgage', 'tax']) for (const r of listed) if (r.saleKind === kind) out.push({ parcel: String(r.parcelNumber) });
  return out;
}
// The city-recordings step (no captcha) for every house that is due; the Records
// site part comes from the Philadelphia Records Lookup script.
async function phillyMortgageCityStep() {
  const targets = await phillyMortgageTargets();
  await phillyMortgages.runCity(PHILLY_MORTGAGES_FILE, targets);
  return targets;
}
// A card's complaint facts, for telling which open mortgage is being foreclosed.
function phillyComplaintOf(c) {
  const p = c.phl || {};
  return { plaintiffs: c.plaintiffs || [c.primaryPlaintiff].filter(Boolean), servicer: p.servicer || '', amount: p.complaintAmount || null };
}
const PIPELINE_DATA_FILE = path.join(CONFIG.outputDir, PIPELINE_FILE);
const CSV_FILE = path.join(CONFIG.outputDir, 'montco-cases.csv');
// User-entered payoff inputs per MontCo case (pasted Recorder index, other liens,
// tax bill, rate). Kept apart from the scraped data so a re-scrape or clear keeps them.
const MONTCO_PAYOFF_FILE = path.join(CONFIG.outputDir, 'montco-payoff.json');
// User tags and notes per MontCo case (keyed by case number). Kept apart from the
// scraped data so a re-scrape or Clear Pipeline keeps them.
const MONTCO_ANNOTATIONS_FILE = path.join(CONFIG.outputDir, 'montco-annotations.json');
// Map coordinates keyed by parcel / address (not by case), so they survive a
// re-scrape or Clear Pipeline and each property is only ever looked up once.
const MONTCO_COORDS_FILE = path.join(CONFIG.outputDir, 'montco-coords.json');
const CAMDEN_COORDS_FILE = path.join(CONFIG.outputDir, 'camden-coords.json');
// Court session cookies (solved locally past the Cloudflare/Turnstile gate),
// uploaded here so the headless scrape can reuse them. Path matches
// montco-courts.js CONFIG.sessionPath so the scraper reads the same file.
const MONTCO_SESSION_FILE = path.join(CONFIG.outputDir, 'montco-session.json');
const CAMDEN_CSV_FILE = path.join(CONFIG.outputDir, 'camden-lis-pendens.csv');
const CAMDEN_DATA_FILE = path.join(CONFIG.outputDir, 'camden-pipeline.json');
const CAMDEN_COURT_REFRESH_BATCH_FILE = path.join(CONFIG.outputDir, 'camden-court-refresh-batch.json');
const CAMDEN_ANNOTATIONS_FILE = path.join(CONFIG.outputDir, 'camden-annotations.json');
// Persistent enrichment cache keyed by parcel (town|block|lot), NOT by instrumentNumber.
// Survives any CSV upload order so resolved addresses are never lost or re-resolved.
const CAMDEN_ENRICH_CACHE_FILE = path.join(CONFIG.outputDir, 'camden-enrichment-cache.json');

// Lis pendens pipelines that share the Camden code: same routes under
// /api/<county>, same page (/<county>.html), same Tampermonkey court search.
// Each county has its own team log (Camden Log, Burlington Log); same team, separate tables.
const PIPELINE_COUNTIES = {
  camden: {
    key: 'camden', label: 'Camden', hasLog: true, parseCSV: parseCamdenCSV,
    logFile: path.join(CONFIG.outputDir, 'camden-log.json'),
    civilViewId: 1, outcomesFile: path.join(CONFIG.outputDir, 'sheriff-outcomes.json'), outcomeScan: null,
    csvFile: CAMDEN_CSV_FILE,
    dataFile: CAMDEN_DATA_FILE,
    refreshBatchFile: CAMDEN_COURT_REFRESH_BATCH_FILE,
    annotationsFile: CAMDEN_ANNOTATIONS_FILE,
    enrichCacheFile: CAMDEN_ENRICH_CACHE_FILE,
    coordsFile: CAMDEN_COORDS_FILE,
    enrich: { running: false, last: null }
  },
  burlington: {
    key: 'burlington', label: 'Burlington', hasLog: true, parseCSV: parseBurlingtonCSV,
    logFile: path.join(CONFIG.outputDir, 'burlington-log.json'),
    civilViewId: 3, outcomesFile: path.join(CONFIG.outputDir, 'burlington-sheriff-outcomes.json'), outcomeScan: null,
    csvFile: path.join(CONFIG.outputDir, 'burlington-lis-pendens.csv'),
    dataFile: path.join(CONFIG.outputDir, 'burlington-pipeline.json'),
    refreshBatchFile: path.join(CONFIG.outputDir, 'burlington-court-refresh-batch.json'),
    annotationsFile: path.join(CONFIG.outputDir, 'burlington-annotations.json'),
    enrichCacheFile: path.join(CONFIG.outputDir, 'burlington-enrichment-cache.json'),
    coordsFile: path.join(CONFIG.outputDir, 'burlington-coords.json'),
    enrich: { running: false, last: null }
  },
  // Philadelphia: mortgage foreclosures from the court's conciliation lists, each case
  // read from its docket by the Philadelphia Docket Lookup Tampermonkey script and posted
  // to /api/philadelphia/dockets. No lis pendens CSV; property facts come from the city's
  // OPA data (scrapers/philly-pipeline.js), which also carries the map coordinates.
  philadelphia: {
    key: 'philadelphia', label: 'Philadelphia', hasLog: true, isPhilly: true,
    // No team list: everyone who opens the Philadelphia Log is an admin, and it keeps
    // its own contacts so the Partner password never sees the NJ ones.
    openLog: true,
    contactsFile: path.join(CONFIG.outputDir, 'philadelphia-log-contacts.json'),
    parseCSV: () => { throw new Error('Philadelphia cases come from the Philadelphia Docket Lookup script, not a CSV upload'); },
    logFile: path.join(CONFIG.outputDir, 'philadelphia-log.json'),
    civilViewId: null, outcomesFile: null, outcomeScan: null,
    csvFile: path.join(CONFIG.outputDir, 'philadelphia-dockets.csv'),
    dataFile: path.join(CONFIG.outputDir, 'philadelphia-pipeline.json'),
    refreshBatchFile: path.join(CONFIG.outputDir, 'philadelphia-court-refresh-batch.json'),
    annotationsFile: path.join(CONFIG.outputDir, 'philadelphia-annotations.json'),
    enrichCacheFile: path.join(CONFIG.outputDir, 'philadelphia-enrichment-cache.json'),
    coordsFile: path.join(CONFIG.outputDir, 'philadelphia-coords.json'),
    coordsLookup: philly.coordsLookup,
    enrich: { running: false, last: null }
  }
};
const CAMDEN = PIPELINE_COUNTIES.camden;
for (const c of Object.values(PIPELINE_COUNTIES)) if (c.hasLog) c.logStore = new CamdenLogStore(c.logFile);
// Contacts (plaintiffs, servicers, attorneys): one list shared by the NJ Logs;
// a county with its own contactsFile (Philadelphia) keeps a separate list.
const logContacts = new JsonStore(path.join(CONFIG.outputDir, 'log-contacts.json'), () => ({ contacts: {} }));
for (const c of Object.values(PIPELINE_COUNTIES)) {
  c.contactsStore = c.contactsFile ? new JsonStore(c.contactsFile, () => ({ contacts: {} })) : logContacts;
}
async function contactsById(county = CAMDEN) { return (await county.contactsStore.read()).contacts || {}; }
// Route prefix matching every pipeline county; handlers read it with countyOf(req).
const COUNTY_API = '/api/:county(camden|burlington|philadelphia)';
function countyOf(req) {
  return PIPELINE_COUNTIES[String((req.params && req.params.county) || 'camden').toLowerCase()] || CAMDEN;
}
const STREETVIEW_CACHE_DIR = path.join(CONFIG.outputDir, 'streetview-cache');
const STREETVIEW_CACHE_MAX_FILES = parseInt(process.env.STREETVIEW_CACHE_MAX_FILES || '8000', 10);
// Street View imagery rarely changes, so a year keeps Google to about one paid request per property.
const STREETVIEW_CACHE_TTL_MS = parseInt(process.env.STREETVIEW_CACHE_TTL_MS || String(365 * 24 * 60 * 60 * 1000), 10);
const LOADED_PHOTOS_FILE = path.join(CONFIG.outputDir, 'loaded-photos.json');

async function ensureDataDir() {
  try { await fs.mkdir(CONFIG.outputDir, { recursive: true }); } catch (e) {}
}

async function ensureStreetViewCacheDir() {
  try { await fs.mkdir(STREETVIEW_CACHE_DIR, { recursive: true }); } catch (e) {}
}

function toCSVField(value) {
  const str = value == null ? '' : String(value);
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

const LATE_TAX_LIEN_SIGNALS = [
  'FINAL JUDGMENT',
  'WRIT OF EXECUTION',
  'FORECLOSURE WRIT NOTICE',
  'ALIAS WRIT',
  'WRIT RETURN'
];

function normalizeCourtDocket(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function findMatchingCourtDocket(normalizedCaseDocket, normalizedDockets) {
  return normalizedDockets.find(docket =>
    docket === normalizedCaseDocket ||
    normalizedCaseDocket.endsWith(docket) ||
    docket.endsWith(normalizedCaseDocket)
  ) || null;
}

function getCourtStageContext(c) {
  return [
    c.courtCaseType || '',
    c.courtDisposition || '',
    c.courtCaseActionsText || '',
    c.courtLatestActionText || ''
  ].join(' ').toUpperCase();
}

function isLateStageTaxLien(c) {
  if ((c.plaintiffType || '').toUpperCase() !== 'TAX_LIEN') return false;
  const context = getCourtStageContext(c);
  return LATE_TAX_LIEN_SIGNALS.some(signal => context.includes(signal));
}

function hasActiveOpenCourtState(c) {
  const rawStatus = String(c.courtStatusRaw || '').toUpperCase();
  const disposition = String(c.courtDisposition || '').toUpperCase();
  return /\bACTIVE\b/.test(rawStatus) || /\bOPEN\b/.test(disposition);
}

async function readJsonFileSafe(filePath, fallback = null) {
  try {
    const content = await fs.readFile(filePath, 'utf8');
    return JSON.parse(content);
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function mapCaseForCourtStatus(c) {
  const searchCandidates = getCourtSearchCandidates(c);
  const searchNames = Array.from(new Set(searchCandidates.map(candidate => candidate.name).filter(Boolean)));

  return {
    instrumentNumber: c.instrumentNumber,
    defendant: c.primaryDefendant,
    searchCandidates,
    searchNames,
    allDefendants: (c.allDefendants || []).filter(n => n),
    plaintiff: c.primaryPlaintiff || '',
    filingDate: c.filingDateISO || c.filingDate || '',
    courtStatus: c.courtStatus || '',
    courtDocketNumber: c.courtDocketNumber || ''
  };
}

function getCourtSearchCandidates(c) {
  const allowSkipOverride = !!(c && c.courtDocketNumber);
  if (Array.isArray(c?.searchCandidates) && c.searchCandidates.length) {
    return c.searchCandidates
      .map(candidate => ({
        name: (candidate?.name || '').trim(),
        partyCode: (candidate?.partyCode || '').trim()
      }))
      .filter(candidate => candidate.name)
      .filter(candidate => allowSkipOverride || !shouldSkipCourtSearchName(candidate.name));
  }

  const receivingParties = (Array.isArray(c?.searchNames) && c.searchNames.length ? c.searchNames : (Array.isArray(c?.defendants) && c.defendants.length ? c.defendants : c?.allDefendants)) || [];
  const deliveryFallbacks = Array.isArray(c?.plaintiffs) ? c.plaintiffs.filter(name => classifyDefendant(name) !== 'ENTITY') : [];

  return Array.from(new Set(
    [
      ...receivingParties.map(name => JSON.stringify({ name: (name || '').trim(), partyCode: 'R' })),
      ...deliveryFallbacks.map(name => JSON.stringify({ name: (name || '').trim(), partyCode: 'D' }))
    ]
  ))
    .map(value => JSON.parse(value))
    .filter(candidate => candidate.name)
    .filter(candidate => allowSkipOverride || !shouldSkipCourtSearchName(candidate.name));
}

function hasCourtLookupInput(c) {
  return !!(c?.courtDocketNumber || getCourtSearchCandidates(c).length);
}

function getDefaultCourtStatusCases(data, { testMode = false } = {}) {
  let cases = (data.cases || []).filter(c => {
    const existingStatus = (c.courtStatus || '').trim().toUpperCase();
    if (existingStatus) return false;
    if (!hasCourtLookupInput(c)) return false;
    return true;
  }).map(mapCaseForCourtStatus);

  if (testMode) {
    cases = cases.slice(0, 10);
  }
  return cases;
}

function getCamdenOpenRefreshCases(data, { testMode = false } = {}) {
  let cases = (data.cases || []).filter(c => {
    const existingStatus = (c.courtStatus || '').toUpperCase();
    if (existingStatus !== 'OPEN' && existingStatus !== 'STAY' && existingStatus !== 'REINSTATED') return false;
    if (!c.courtDocketNumber) return false;
    if (!hasCourtLookupInput(c)) return false;
    return true;
  }).map(mapCaseForCourtStatus);

  if (testMode) {
    cases = cases.slice(0, 10);
  }
  return cases;
}

function getRemainingBatchCases(batch) {
  const completed = batch && batch.completed ? batch.completed : {};
  return (batch?.queue || []).filter(c => !completed[c.instrumentNumber]);
}

function getNextBatchInstrumentNumber(batch) {
  const nextCase = getRemainingBatchCases(batch)[0];
  return nextCase ? nextCase.instrumentNumber : null;
}

function summarizeCourtRefreshBatch(batch) {
  if (!batch) return null;
  const remainingCases = getRemainingBatchCases(batch);
  return {
    batchId: batch.batchId,
    status: batch.status,
    mode: batch.mode,
    testMode: !!batch.testMode,
    total: batch.total || (batch.queue || []).length,
    completedCount: Object.keys(batch.completed || {}).length,
    remainingCount: remainingCases.length,
    currentInstrumentNumber: batch.currentInstrumentNumber || getNextBatchInstrumentNumber(batch),
    startedAt: batch.startedAt || null,
    updatedAt: batch.updatedAt || null,
    completedAt: batch.completedAt || null
  };
}

async function loadCourtRefreshBatch(county = CAMDEN) {
  return readJsonFileSafe(county.refreshBatchFile, null);
}

async function saveCourtRefreshBatch(batch, county = CAMDEN) {
  await ensureDataDir();
  await fs.writeFile(county.refreshBatchFile, JSON.stringify(batch, null, 2));
}

function buildCourtRefreshBatch(cases, { testMode = false } = {}) {
  const now = new Date().toISOString();
  return {
    batchId: crypto.randomUUID(),
    mode: 'open-refresh',
    testMode,
    status: 'running',
    startedAt: now,
    updatedAt: now,
    completedAt: null,
    total: cases.length,
    queue: cases,
    completed: {},
    currentInstrumentNumber: cases[0] ? cases[0].instrumentNumber : null
  };
}

async function markCourtRefreshBatchProgress(batchId, instrumentNumber, status = '', county = CAMDEN) {
  const batch = await loadCourtRefreshBatch(county);
  if (!batch || batch.status !== 'running' || batch.batchId !== batchId) {
    return null;
  }

  const hasCase = (batch.queue || []).some(c => c.instrumentNumber === instrumentNumber);
  if (!hasCase) {
    return batch;
  }

  const now = new Date().toISOString();
  batch.completed = batch.completed || {};
  batch.completed[instrumentNumber] = {
    at: now,
    status: status || ''
  };
  batch.updatedAt = now;

  const remaining = getRemainingBatchCases(batch);
  if (remaining.length === 0) {
    batch.status = 'completed';
    batch.completedAt = now;
    batch.currentInstrumentNumber = null;
  } else {
    batch.currentInstrumentNumber = remaining[0].instrumentNumber;
  }

  await saveCourtRefreshBatch(batch, county);
  return batch;
}

// Tabs a password can open, or null when it isn't a site password at all.
function tabsFor(token) {
  if (token && token === SITE_PASSWORD) return ['sheriff', 'montco', 'camden', 'burlington', 'philadelphia'];
  if (PARTNER_PASSWORD && token === PARTNER_PASSWORD) return ['sheriff', 'montco', 'philadelphia'];
  return null;
}

function isOwner(token) {
  return !!token && token === SITE_PASSWORD;
}

app.post('/api/auth', (req, res) => {
  const tabs = tabsFor(req.body?.password);
  if (tabs) res.json({ success: true, tabs, owner: isOwner(req.body.password) });
  else res.status(401).json({ success: false, error: 'Invalid password' });
});

// Serve NJ Courts credentials for Tampermonkey auto-login after CAPTCHA recovery
app.get('/api/nj-courts-creds', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const token = req.query.token || req.headers['x-auth-token'];
  if (token !== SITE_PASSWORD) return res.status(401).json({ error: 'Unauthorized' });
  const user = process.env.NJ_COURTS_USER;
  const pass = process.env.NJ_COURTS_PASS;
  if (!user || !pass) return res.status(500).json({ error: 'NJ_COURTS_USER and NJ_COURTS_PASS env vars not set' });
  res.json({ user, pass });
});

const checkAuth = (req, res, next) => {
  const authHeader = req.headers['x-auth-token'];
  if (tabsFor(authHeader)) next();
  else res.status(401).json({ error: 'Unauthorized' });
};

function isAuthorized(req) {
  const authHeader = req.headers['x-auth-token'];
  const tokenQuery = req.query.token;
  return !!(tabsFor(authHeader) || tabsFor(tokenQuery));
}

// Every Camden endpoint sits behind this, so a password without the Camden tab
// gets a 403 here whichever Camden route it tries.
for (const county of Object.values(PIPELINE_COUNTIES)) {
  app.use('/api/' + county.key, (req, res, next) => {
    if (req.method === 'OPTIONS') return next();
    const tabs = tabsFor(req.headers['x-auth-token'] || req.query.token);
    if (!tabs) return res.status(401).json({ error: 'Unauthorized' });
    if (!tabs.includes(county.key)) return res.status(403).json({ error: `No access to the ${county.label} Pipeline` });
    next();
  });
}

// MontCo court-data upload, the court session, scraping and data-maintenance actions
// stay with the site password. (Prefix match: '/api/pipeline/scrape' also covers
// /scrape/status and /scrape/stop.)
app.use([
  '/api/montco/session', '/api/pipeline/upload-csv', '/api/pipeline/csv-status',
  '/api/pipeline/scrape', '/api/pipeline/clear', '/api/pipeline/match-parcels',
  '/api/pipeline/recorder-refresh'
], (req, res, next) => {
  const token = req.headers['x-auth-token'];
  if (isOwner(token)) return next();
  if (tabsFor(token)) return res.status(403).json({ error: 'Court data is managed by the site owner' });
  res.status(401).json({ error: 'Unauthorized' });
});

app.get('/api/streetview-mode/config', checkAuth, (req, res) => {
  res.json({ requiresPasskey: !!STREETVIEW_MODE_PASSKEY });
});

app.post('/api/streetview-mode/unlock', checkAuth, (req, res) => {
  const passkey = (req.body?.passkey || '').toString();
  if (!STREETVIEW_MODE_PASSKEY) {
    return res.json({ success: true, unlocked: true, requiresPasskey: false });
  }
  if (passkey === STREETVIEW_MODE_PASSKEY) {
    return res.json({ success: true, unlocked: true, requiresPasskey: true });
  }
  return res.status(403).json({ success: false, unlocked: false, error: 'Invalid passkey' });
});

async function trimStreetViewCache() {
  try {
    const files = await fs.readdir(STREETVIEW_CACHE_DIR);
    if (files.length <= STREETVIEW_CACHE_MAX_FILES) return;

    const stats = await Promise.all(files.map(async (name) => {
      const filePath = path.join(STREETVIEW_CACHE_DIR, name);
      const st = await fs.stat(filePath);
      return { name, filePath, mtimeMs: st.mtimeMs };
    }));

    stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const toDelete = stats.slice(0, stats.length - STREETVIEW_CACHE_MAX_FILES);
    await Promise.all(toDelete.map((f) => fs.unlink(f.filePath).catch(() => {})));
  } catch (e) {
    // best effort
  }
}

app.get('/api/streetview', async (req, res) => {
  try {
    if (!isAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });

    const location = (req.query.location || '').toString().trim();
    const size = (req.query.size || '600x400').toString().trim();
    const heading = (req.query.heading || '').toString().trim();
    const pitch = (req.query.pitch || '').toString().trim();
    const fov = (req.query.fov || '').toString().trim();
    const key = (req.query.key || process.env.GOOGLE_MAPS_API_KEY || '').toString().trim();

    if (!location) return res.status(400).json({ error: 'Missing location' });
    if (!key) return res.status(400).json({ error: 'Missing Google Maps API key' });
    if (!/^\d{2,4}x\d{2,4}$/.test(size)) return res.status(400).json({ error: 'Invalid size format' });

    const params = new URLSearchParams({ size, location, key });
    if (heading) params.set('heading', heading);
    if (pitch) params.set('pitch', pitch);
    if (fov) params.set('fov', fov);

    const cacheIdentity = `${size}|${location}|${heading}|${pitch}|${fov}`;
    const cacheKey = crypto.createHash('sha1').update(cacheIdentity).digest('hex');
    const cacheFile = path.join(STREETVIEW_CACHE_DIR, `${cacheKey}.jpg`);

    await ensureDataDir();
    await ensureStreetViewCacheDir();

    try {
      const st = await fs.stat(cacheFile);
      const ageMs = Date.now() - st.mtimeMs;
      if (ageMs <= STREETVIEW_CACHE_TTL_MS) {
        const bytes = await fs.readFile(cacheFile);
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Cache-Control', 'private, max-age=86400');
        return res.send(bytes);
      }
    } catch (e) {
      // cache miss/expired
    }

    const googleUrl = `https://maps.googleapis.com/maps/api/streetview?${params.toString()}`;
    const upstream = await fetch(googleUrl);
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => '');
      return res.status(upstream.status).send(text || 'Street View request failed');
    }

    const buffer = Buffer.from(await upstream.arrayBuffer());
    await fs.writeFile(cacheFile, buffer);
    trimStreetViewCache();

    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    return res.send(buffer);
  } catch (error) {
    console.error('Street View proxy error:', error.message);
    return res.status(500).json({ error: 'Street View proxy failed' });
  }
});

// ============== LOADED PHOTOS ==============
// Cards someone clicked "Load Photo" on, per page, so every browser shows those
// photos from the Street View cache instead of a button. Keyed by case number
// (MontCo) or property id (Sheriff Sales).
const LOADED_PHOTO_PAGES = ['sheriff', 'montco'];
let loadedPhotosReady = null;
let loadedPhotosWrite = Promise.resolve();

function readLoadedPhotos() {
  if (!loadedPhotosReady) {
    loadedPhotosReady = readJsonFileSafe(LOADED_PHOTOS_FILE, {})
      .then(data => data || {})
      .catch(err => { loadedPhotosReady = null; throw err; });
  }
  return loadedPhotosReady;
}

app.get('/api/loaded-photos/:page', checkAuth, async (req, res) => {
  if (!LOADED_PHOTO_PAGES.includes(req.params.page)) return res.status(404).json({ error: 'Unknown page' });
  try {
    const state = await readLoadedPhotos();
    res.json({ ids: state[req.params.page] || [] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/loaded-photos/:page', checkAuth, async (req, res) => {
  const page = req.params.page;
  if (!LOADED_PHOTO_PAGES.includes(page)) return res.status(404).json({ error: 'Unknown page' });
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : [])
    .filter(id => typeof id === 'string' && id && id.length <= 200)
    .slice(0, 5000);
  try {
    const state = await readLoadedPhotos();
    const set = new Set(state[page] || []);
    const before = set.size;
    ids.forEach(id => set.add(id));
    if (set.size !== before) {
      state[page] = Array.from(set);
      // Chain writes so two clicks at once can't interleave the temp-file swap.
      loadedPhotosWrite = loadedPhotosWrite.catch(() => {}).then(async () => {
        await ensureDataDir();
        const tmp = LOADED_PHOTOS_FILE + '.tmp';
        await fs.writeFile(tmp, JSON.stringify(state));
        await fs.rename(tmp, LOADED_PHOTOS_FILE);
      });
      await loadedPhotosWrite;
    }
    res.json({ success: true, count: set.size });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// MontCo Track: the MontCo page in a stripped-down mode showing only cards tagged TRACK.
app.get('/montco-track', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'pipeline.html'));
});

// Camden Track: the Camden page in a stripped-down mode showing only cards tagged TRACK.
// Same page, so cards stay identical; its data comes from /api/camden (site password only).
app.get('/camden-track', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'camden.html'));
});

// NJ Pipeline: Camden and Burlington on one page (the Camden page, which loads every
// county the password opens). Burlington Track is the same page reading its county
// from the URL.
app.get(['/nj-pipeline', '/philadelphia-pipeline', '/burlington-track', '/philadelphia-track'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'camden.html'));
});
// The old per-county pipeline pages open the NJ Pipeline with that county picked,
// keeping any ?case= from a Log link or a bookmark.
app.get(['/camden.html', '/burlington.html'], (req, res) => {
  const county = req.path.startsWith('/burlington') ? 'burlington' : 'camden';
  const params = new URLSearchParams(req.query);
  params.set('county', county);
  res.redirect(302, '/nj-pipeline?' + params.toString());
});
// Burlington Log: the Camden Log page, reading the county from the URL.
app.get(['/burlington-log', '/philadelphia-log'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'camden-log.html'));
});

app.use(express.static('public'));

// ============== CSV UPLOAD ENDPOINT ==============

app.post('/api/pipeline/upload-csv', checkAuth, async (req, res) => {
  try {
    const { csvData, filename } = req.body;
    
    if (!csvData) {
      return res.status(400).json({ error: 'No CSV data provided' });
    }
    
    // Validate it looks like a CSV with expected headers
    const firstLine = csvData.split('\n')[0].toLowerCase();
    if (!firstLine.includes('casenumber') || !firstLine.includes('defendant')) {
      return res.status(400).json({ 
        error: 'Invalid CSV format. Make sure you exported from the Montgomery County court website.' 
      });
    }
    
    // Count rows
    const lines = csvData.split('\n').filter(l => l.trim());
    const rowCount = lines.length - 1; // Exclude header
    
    // Save to data directory
    await ensureDataDir();
    await fs.writeFile(CSV_FILE, csvData, 'utf8');
    
    res.json({ 
      success: true, 
      message: `CSV uploaded successfully`,
      filename: filename || 'montco-cases.csv',
      rowCount,
      savedTo: CSV_FILE
    });
    
  } catch (error) {
    console.error('CSV upload error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Check if CSV exists
app.get('/api/pipeline/csv-status', checkAuth, async (req, res) => {
  try {
    const stats = await fs.stat(CSV_FILE);
    const content = await fs.readFile(CSV_FILE, 'utf8');
    const lines = content.split('\n').filter(l => l.trim());
    
    res.json({
      exists: true,
      filename: 'montco-cases.csv',
      size: stats.size,
      rowCount: lines.length - 1,
      lastModified: stats.mtime
    });
  } catch (error) {
    res.json({ exists: false });
  }
});

// ============== PROPERTIES API ==============

app.options('/api/properties', cors());
app.get('/api/properties', cors({
  origin: '*',
  allowedHeaders: ['Content-Type', 'X-Auth-Token']
}), checkAuth, async (req, res) => {
  try {
    const data = await fs.readFile(DATA_FILE, 'utf8');
    const jsonData = JSON.parse(data);
    let properties = jsonData.properties;
    
    if (req.query.maxDebt) properties = properties.filter(p => p.debtAmount <= parseFloat(req.query.maxDebt));
    if (req.query.county) properties = properties.filter(p => p.county === req.query.county);
    if (req.query.city) properties = properties.filter(p => p.city.toLowerCase().includes(req.query.city.toLowerCase()));
    if (req.query.minDebt) properties = properties.filter(p => p.debtAmount >= parseFloat(req.query.minDebt));
    
    const sortBy = req.query.sortBy || 'debtAmount';
    const sortOrder = req.query.sortOrder === 'desc' ? -1 : 1;
    properties.sort((a, b) => {
      if (sortBy === 'debtAmount') return (a.debtAmount - b.debtAmount) * sortOrder;
      if (sortBy === 'salesDate') return (new Date(a.salesDate) - new Date(b.salesDate)) * sortOrder;
      return 0;
    });
    
    res.json({ lastUpdated: jsonData.lastUpdated, totalProperties: properties.length, sources: jsonData.sources, properties });
  } catch (error) {
    if (error.code === 'ENOENT') {
      res.json({ lastUpdated: null, totalProperties: 0, sources: {}, properties: [], message: 'No data yet.' });
    } else {
      res.status(500).json({ error: error.message });
    }
  }
});

app.get('/api/properties/:id', checkAuth, async (req, res) => {
  try {
    const data = await fs.readFile(DATA_FILE, 'utf8');
    const jsonData = JSON.parse(data);
    const property = jsonData.properties.find(p => p.propertyId === req.params.id);
    if (property) res.json(property);
    else res.status(404).json({ error: 'Property not found' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/stats', checkAuth, async (req, res) => {
  try {
    const data = await fs.readFile(DATA_FILE, 'utf8');
    const jsonData = JSON.parse(data);
    const properties = jsonData.properties;
    const stats = {
      lastUpdated: jsonData.lastUpdated,
      total: properties.length,
      bySources: jsonData.sources,
      byCounty: {},
      byStatus: {},
      debtRange: properties.length > 0 ? {
        min: Math.min(...properties.map(p => p.debtAmount)),
        max: Math.max(...properties.map(p => p.debtAmount)),
        avg: properties.reduce((sum, p) => sum + p.debtAmount, 0) / properties.length
      } : { min: 0, max: 0, avg: 0 }
    };
    properties.forEach(p => {
      stats.byCounty[p.county] = (stats.byCounty[p.county] || 0) + 1;
      stats.byStatus[p.status] = (stats.byStatus[p.status] || 0) + 1;
    });
    res.json(stats);
  } catch (error) {
    res.json({ lastUpdated: null, total: 0, bySources: {} });
  }
});

let isScrapingInProgress = false;
let lastScrapeStatus = null;

app.post('/api/scrape', checkAuth, async (req, res) => {
  if (isScrapingInProgress) return res.status(429).json({ error: 'Scrape already in progress', status: lastScrapeStatus });
  isScrapingInProgress = true;
  lastScrapeStatus = { started: new Date().toISOString(), status: 'running' };
  res.json({ message: 'Scrape started', status: lastScrapeStatus });
  try {
    const properties = await runScraper();
    afterSheriffScrape();
    lastScrapeStatus = { completed: new Date().toISOString(), status: 'completed', propertiesFound: properties.length };
  } catch (error) {
    lastScrapeStatus = { completed: new Date().toISOString(), status: 'error', error: error.message };
  } finally {
    isScrapingInProgress = false;
  }
});

app.get('/api/scrape/status', checkAuth, (req, res) => {
  res.json({ inProgress: isScrapingInProgress, lastStatus: lastScrapeStatus });
});

// Philadelphia's sheriff lists only (two plain pages, seconds), between nightly scrapes.
async function refreshPhillySheriffOnly() {
  if (isScrapingInProgress) return null;
  isScrapingInProgress = true;
  try { return await phillySheriff.refreshPropertiesFile(DATA_FILE, PHILLY_SHERIFF_FILE); }
  finally { isScrapingInProgress = false; }
}
// Philadelphia mortgage amounts: start/stop the background run, see how far it got,
// and type in an amount the scan couldn't give.
// The Philadelphia Records Lookup script (scrapers/philly-records-tampermonkey.user.js)
// runs on the Records site in a person's own browser: it asks for the queue, then
// hands over each mortgage's Related Documents page and free copy. The site
// password comes as ?token=, like the docket script.
app.options('/api/philadelphia/mortgages/*', cors());
app.get('/api/philadelphia/mortgages/queue', cors(), async (req, res) => {
  try {
    const targets = await phillyMortgageCityStep();
    res.json(await phillyMortgages.queue(PHILLY_MORTGAGES_FILE, targets, Math.min(200, Number(req.query.limit) || 50)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/philadelphia/mortgages/related', cors(), async (req, res) => {
  const b = req.body || {};
  try { res.json(await phillyMortgages.applyRelated(PHILLY_MORTGAGES_FILE, String(b.doc || ''), String(b.html || ''))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/philadelphia/mortgages/copy', cors(), express.raw({ type: () => true, limit: '40mb' }), async (req, res) => {
  try {
    // ?background=1: answer at once and read the scan while the script fetches the next one.
    if (req.query.background) return res.json(phillyMortgages.queueCopy(PHILLY_MORTGAGES_FILE, String(req.query.doc || ''), req.body));
    res.json(await phillyMortgages.applyCopy(PHILLY_MORTGAGES_FILE, String(req.query.doc || ''), req.body));
  }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/philadelphia/mortgages/copy-failed', cors(), async (req, res) => {
  const b = req.body || {};
  try { res.json(await phillyMortgages.copyFailed(PHILLY_MORTGAGES_FILE, String(b.doc || ''), b.error)); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/philadelphia/mortgages/status', async (req, res) => {
  const out = phillyMortgages.status();
  out.reading = phillyMortgages.readingCount();
  try {
    const store = await phillyMortgages.snapshot(PHILLY_MORTGAGES_FILE);
    const docs = Object.values(store.docs || {});
    out.totals = { houses: Object.keys(store.parcels || {}).length, mortgages: docs.length, open: docs.filter(d => d.status === 'open').length, paid: docs.filter(d => d.status === 'paid').length, amounts: docs.filter(d => d.amount != null || d.manualAmount != null).length, notChecked: docs.filter(d => !d.relatedAt).length };
  } catch (e) {}
  res.json(out);
});
app.post('/api/philadelphia/mortgages/:doc/amount', async (req, res) => {
  const raw = req.body && req.body.amount;
  const amount = raw == null || raw === '' ? null : Number(String(raw).replace(/[$,\s]/g, ''));
  if (amount != null && !(amount > 0)) return res.status(400).json({ error: 'Enter a dollar amount' });
  try { await phillyMortgages.setManualAmount(PHILLY_MORTGAGES_FILE, req.params.doc, amount); res.json({ success: true, amount }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/sheriff/philadelphia/refresh', async (req, res) => {
  if (!isOwner(req.headers['x-auth-token'])) return res.status(403).json({ error: 'Owner password required' });
  try {
    const n = await refreshPhillySheriffOnly();
    if (n == null) return res.status(429).json({ error: 'A sheriff scrape is already running' });
    res.json({ listings: n });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// One-shot seed endpoint. Bootstrap path for Camden — its CivilView walls
// our Render IP at 24–120 detail fetches/day, but a residential IP can hit
// all 206 in 30s. The browser fetches + parses missing details from
// salesweb.civilview.com, then POSTs them here so properties.json starts
// out fully enriched. From then on, the cron's skip-known logic keeps each
// day's fetch count well under Camden's per-IP budget.
//
// Updates only — does not insert new listings (that's the scraper's job).
// Only touches detail-page fields; preserves anything else on the row.
const DETAIL_FIELDS = [
  'sheriffNumber', 'courtCase', 'salesDate', 'plaintiff', 'defendant',
  'address', 'city', 'state', 'zipCode', 'debtAmount', 'attorney',
  'attorneyPhone', 'parcelNumber', 'description', 'status', 'statusHistory',
  'township', 'detailUrl'
];
app.options('/api/sheriff/upload-details', cors());
app.post('/api/sheriff/upload-details', cors({
  origin: '*',
  allowedHeaders: ['Content-Type', 'X-Auth-Token']
}), checkAuth, async (req, res) => {
  try {
    const updates = Array.isArray(req.body?.updates) ? req.body.updates : null;
    if (!updates) return res.status(400).json({ error: 'Body must be { updates: [...] }' });

    const raw = await fs.readFile(DATA_FILE, 'utf8');
    const data = JSON.parse(raw);
    const byId = new Map((data.properties || []).map(p => [p.propertyId, p]));

    let updated = 0;
    let notFound = 0;
    for (const u of updates) {
      if (!u.propertyId) continue;
      const target = byId.get(u.propertyId);
      if (!target) { notFound++; continue; }
      for (const f of DETAIL_FIELDS) {
        if (u[f] === undefined) continue;
        if (typeof u[f] === 'string' && u[f].trim() === '') continue;
        target[f] = u[f];
      }
      updated++;
    }

    data.properties.sort((a, b) => (a.debtAmount || 0) - (b.debtAmount || 0));
    data.lastUpdated = new Date().toISOString();
    await fs.writeFile(DATA_FILE, JSON.stringify(data, null, 2));
    res.json({ updated, notFound, total: data.properties.length });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/export/csv', checkAuth, async (req, res) => {
  try {
    const data = await fs.readFile(DATA_FILE, 'utf8');
    const jsonData = JSON.parse(data);
    const headers = ['Address', 'City', 'State', 'Zip', 'Debt Amount', 'Defendant', 'Plaintiff', 'Sheriff #', 'Court Case', 'Sale Date', 'Status', 'Attorney', 'County', 'URL'];
    const rows = jsonData.properties.map(p => [
      `"${p.address}"`, p.city, p.state, p.zipCode, p.debtAmount,
      `"${(p.defendant || '').replace(/"/g, '""')}"`, `"${(p.plaintiff || '').replace(/"/g, '""')}"`,
      p.sheriffNumber, p.courtCase, p.salesDate, p.status, `"${(p.attorney || '').replace(/"/g, '""')}"`, p.county, p.detailUrl
    ]);
    const csv = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=foreclosures.csv');
    res.send(csv);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============== PIPELINE API (Montgomery County) ==============

async function readMontcoAnnotations() {
  try {
    return JSON.parse(await fs.readFile(MONTCO_ANNOTATIONS_FILE, 'utf8'));
  } catch (e) {
    return {};
  }
}

// Writes are serialized so two quick saves (a tag and a note) can't overwrite each other.
let montcoAnnotationsWrite = Promise.resolve();
function updateMontcoAnnotations(mutate) {
  const run = montcoAnnotationsWrite.then(async () => {
    const all = await readMontcoAnnotations();
    mutate(all);
    const tmp = MONTCO_ANNOTATIONS_FILE + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(all, null, 2));
    await fs.rename(tmp, MONTCO_ANNOTATIONS_FILE);
    return all;
  });
  montcoAnnotationsWrite = run.catch(() => {});
  return run;
}

function attachMontcoAnnotations(cases, annotations) {
  for (const c of cases) {
    const a = annotations[c.caseNumber] || {};
    c.userTags = Array.isArray(a.userTags) ? a.userTags : [];
    c.userNotes = typeof a.userNotes === 'string' ? a.userNotes : '';
  }
  return cases;
}

// Case numbers posted by a card: the card's own case plus every case stacked on its parcel.
function postedCaseNumbers(body) {
  const list = Array.isArray(body.caseNumbers) ? body.caseNumbers : [body.caseNumber];
  return [...new Set(list.map(x => String(x || '').trim()).filter(x => /^[\w-]{1,40}$/.test(x)))].slice(0, 100);
}

async function readPayoffInputs() {
  try {
    return JSON.parse(await fs.readFile(MONTCO_PAYOFF_FILE, 'utf8'));
  } catch (e) {
    return {};
  }
}

async function writePayoffInputs(all) {
  const tmp = MONTCO_PAYOFF_FILE + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(all, null, 2));
  await fs.rename(tmp, MONTCO_PAYOFF_FILE);
}

// Estimates are computed per request so the "as of" date is always today.
// Cases on the same parcel share one estimate: the open mortgage foreclosure is
// the senior debt and every other court case on the parcel is a junior lien.
const parcelKey = (c) => String(c.parcelNumber || '').split(',')[0].trim();

// The mortgage case is the senior debt even when it reads CLOSED: the loan was
// reinstated, modified, paid off or sold, and a municipal lien must never be
// mistaken for the whole payoff. Prefer an open mortgage case, then a closed one.
function pickSeniorCase(members) {
  const newest = (arr) => [...arr].sort((a, b) => String(b.commencedDate || '').localeCompare(String(a.commencedDate || '')))[0];
  const mortgages = members.filter(m => m.caseTypeKind === 'mortgage');
  const openMortgages = mortgages.filter(m => !isClosedCase(m));
  if (openMortgages.length) return newest(openMortgages);
  if (mortgages.length) return newest(mortgages);
  const open = members.filter(m => !isClosedCase(m));
  return newest(open.length ? open : members);
}

// Inputs saved on any card of the parcel apply to the whole parcel (latest wins).
function groupInputs(members, payoffInputs) {
  return members.map(m => payoffInputs[m.caseNumber]).filter(Boolean)
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0] || {};
}

// recorderCache: { "<12-digit parcel>": { text, fetchedAt, total, truncated } } from
// the automatic Recorder lookup. A pasted index on the card takes precedence.
function attachPayoffs(cases, payoffInputs, recorderCache = {}) {
  const groups = new Map();
  for (const c of cases) {
    const key = parcelKey(c) || `case:${c.caseNumber}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  for (const [key, members] of groups) {
    const senior = pickSeniorCase(members);
    const inputs = groupInputs(members, payoffInputs);
    const auto = recorderCache[recorderParcelKey(key)];
    const useAuto = !(inputs.recorderText || '').trim() && auto && auto.text != null && auto.fetchedAt;
    let payoff;
    try {
      payoff = estimatePayoff(senior, {
        ...inputs,
        recorderText: useAuto ? auto.text : inputs.recorderText,
        courtCases: members.filter(m => m !== senior)
      });
      payoff.seniorCase = senior.caseNumber;
      payoff.primaryCaseKind = senior.caseTypeKind || 'other';
      payoff.recorderAuto = useAuto ? { fetchedAt: auto.fetchedAt, total: auto.total, truncated: !!auto.truncated } : null;
    } catch (e) {
      payoff = { error: e.message };
    }
    for (const m of members) {
      m.payoff = payoff;
      m.payoffInputs = inputs;
    }
  }
  return cases;
}

// Closed cases from the uploaded court spreadsheet, grouped by defendant, so a card
// can say the defendant has struggled before. Only OPEN cases become pipeline cases,
// so these are otherwise invisible. Re-read only when a new spreadsheet is uploaded.
let montcoClosedHistory = { mtimeMs: -1, byKey: new Map() };
async function readMontcoClosedHistory() {
  let stat;
  try { stat = await fs.stat(CSV_FILE); } catch (e) { return new Map(); }
  if (stat.mtimeMs === montcoClosedHistory.mtimeMs) return montcoClosedHistory.byKey;
  const byKey = new Map();
  try {
    for (const row of await parseMontcoCourtCSV(CSV_FILE)) {
      if (!/CLOSED/i.test(row.status || '')) continue;
      const key = defendantKey(row.defendant);
      if (!key) continue;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push({
        caseNumber: row.caseNumber,
        filed: row.commencedDate || '',
        caseType: row.caseType || '',
        status: String(row.status || '').replace(/^\d+\s*-\s*/, '').trim()
      });
    }
  } catch (e) {
    console.error('[montco] could not read court spreadsheet for defendant history:', e.message);
  }
  montcoClosedHistory = { mtimeMs: stat.mtimeMs, byKey };
  return byKey;
}

app.get('/api/pipeline', checkAuth, async (req, res) => {
  try {
    const data = await fs.readFile(PIPELINE_DATA_FILE, 'utf8');
    const jsonData = JSON.parse(data);
    let cases = jsonData.cases;
    attachPayoffs(cases, await readPayoffInputs(), await readRecorderCache());
    attachMontcoAnnotations(cases, await readMontcoAnnotations());
    for (const c of cases) c.defendantKey = defendantKey(c.defendant);

    if (req.query.grade) {
      const grades = req.query.grade.toUpperCase().split(',');
      cases = cases.filter(c => grades.includes(c.leadGrade));
    }
    if (req.query.minScore) cases = cases.filter(c => (c.leadScore || 0) >= parseInt(req.query.minScore));
    if (req.query.status) cases = cases.filter(c => c.status.toLowerCase().includes(req.query.status.toLowerCase()));
    if (req.query.hasJudgement === 'true') cases = cases.filter(c => c.hasJudgement);
    else if (req.query.hasJudgement === 'false') cases = cases.filter(c => !c.hasJudgement);
    if (req.query.hasDefendantAttorney === 'true') cases = cases.filter(c => c.docketSummary?.hasDefendantAttorney);
    else if (req.query.hasDefendantAttorney === 'false') cases = cases.filter(c => !c.docketSummary?.hasDefendantAttorney);
    if (req.query.hasDefendantResponse === 'true') cases = cases.filter(c => c.docketSummary?.hasDefendantResponse);
    else if (req.query.hasDefendantResponse === 'false') cases = cases.filter(c => !c.docketSummary?.hasDefendantResponse);
    if (req.query.hasDefaultMotion === 'true') cases = cases.filter(c => c.docketSummary?.hasDefaultMotion);
    if (req.query.minDaysOpen) cases = cases.filter(c => (c.daysOpen || 0) >= parseInt(req.query.minDaysOpen));
    if (req.query.maxDaysOpen) cases = cases.filter(c => (c.daysOpen || 0) <= parseInt(req.query.maxDaysOpen));
    if (req.query.city) cases = cases.filter(c => (c.propertyCity || '').toLowerCase().includes(req.query.city.toLowerCase()));
    
    const sortBy = req.query.sortBy || 'leadScore';
    const sortOrder = req.query.sortOrder === 'asc' ? 1 : -1;
    cases.sort((a, b) => {
      if (sortBy === 'leadScore') return ((a.leadScore || 0) - (b.leadScore || 0)) * sortOrder;
      if (sortBy === 'daysOpen') return ((a.daysOpen || 0) - (b.daysOpen || 0)) * sortOrder;
      if (sortBy === 'commencedDate') return (new Date(a.commencedDate) - new Date(b.commencedDate)) * sortOrder;
      return 0;
    });
    
    const closedHistory = await readMontcoClosedHistory();
    const defendantHistory = {};
    for (const c of cases) {
      if (c.defendantKey && closedHistory.has(c.defendantKey)) defendantHistory[c.defendantKey] = closedHistory.get(c.defendantKey);
    }
    res.json({ lastUpdated: jsonData.lastUpdated, totalCases: cases.length, sources: jsonData.sources, statistics: jsonData.statistics, cases, defendantHistory });
  } catch (error) {
    if (error.code === 'ENOENT') {
      res.json({ lastUpdated: null, totalCases: 0, sources: {}, statistics: {}, cases: [], message: 'No pipeline data yet.' });
    } else {
      res.status(500).json({ error: error.message });
    }
  }
});

// Map coordinates for the pipeline cards, keyed by case id. Missing ones are looked
// up in the background (the county's parcel layer, then the Census geocoder) and
// cached by parcel/address; the page polls while `running` is true.
// Shared by MontCo (/api/pipeline/coords) and Camden (/api/camden/coords).
const COORDS_RETRY_MS = 60 * 1000;

function coordsHandler({ label, dataFile, cacheFile, lookup, idOf }) {
  let job = { running: false, total: 0, done: 0, error: null, lastAttempt: 0 };

  function startFill(cases, cache) {
    job = { running: true, total: 0, done: 0, error: null, lastAttempt: Date.now() };
    const current = job;
    (async () => {
      try {
        await lookup.fillCoords({
          cases,
          cache,
          save: async () => {
            const tmp = cacheFile + '.tmp';
            await fs.writeFile(tmp, JSON.stringify(cache));
            await fs.rename(tmp, cacheFile);
          },
          onProgress: ({ total, done }) => { current.total = total; current.done = done; }
        });
      } catch (error) {
        current.error = error.message;
        console.error(`[${label}-coords] lookup failed:`, error.message);
      } finally {
        current.running = false;
      }
    })();
  }

  return async (req, res) => {
    try {
      let cases = [];
      try {
        cases = JSON.parse(await fs.readFile(dataFile, 'utf8')).cases || [];
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      let cache = {};
      try { cache = JSON.parse(await fs.readFile(cacheFile, 'utf8')); } catch (e) {}

      const coords = {};
      for (const c of cases) {
        const ll = lookup.coordsForCase(c, cache);
        const id = idOf(c);
        if (ll && id) coords[id] = ll;
      }
      const pending = lookup.pendingLookups(cases, cache);
      const pendingCount = pending.parcels.length + pending.addresses.length;
      // After a failed attempt (parcel or Census service down), wait before trying again.
      const coolingDown = job.error && Date.now() - job.lastAttempt < COORDS_RETRY_MS;
      if (pendingCount && !job.running && !coolingDown) startFill(cases, cache);
      res.json({
        coords,
        running: job.running,
        pending: pendingCount,
        total: job.total,
        done: job.done,
        error: job.running ? null : job.error
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  };
}

app.get('/api/pipeline/coords', checkAuth, coordsHandler({
  label: 'montco',
  dataFile: PIPELINE_DATA_FILE,
  cacheFile: MONTCO_COORDS_FILE,
  lookup: montcoCoords,
  idOf: c => c.caseNumber
}));

app.get('/api/pipeline/stats', checkAuth, async (req, res) => {
  try {
    const data = await fs.readFile(PIPELINE_DATA_FILE, 'utf8');
    const jsonData = JSON.parse(data);
    const cases = jsonData.cases || [];
    const stats = jsonData.statistics || { total: cases.length, byGrade: { A: 0, B: 0, C: 0, D: 0, F: 0 } };
    stats.lastUpdated = jsonData.lastUpdated;
    stats.sources = jsonData.sources;
    if (!stats.byGrade || !Object.keys(stats.byGrade).length) {
      stats.byGrade = { A: 0, B: 0, C: 0, D: 0, F: 0 };
      cases.forEach(c => stats.byGrade[c.leadGrade || 'C']++);
    }
    if (!stats.avgDaysOpen && cases.length) {
      stats.avgDaysOpen = Math.round(cases.reduce((sum, c) => sum + (c.daysOpen || 0), 0) / cases.length);
    }
    if (!stats.avgLeadScore && cases.length) {
      stats.avgLeadScore = Math.round(cases.reduce((sum, c) => sum + (c.leadScore || 0), 0) / cases.length);
    }
    stats.noDefendantResponse = cases.filter(c => !c.docketSummary?.hasDefendantResponse).length;
    stats.noDefendantAttorney = cases.filter(c => !c.docketSummary?.hasDefendantAttorney).length;
    res.json(stats);
  } catch (error) {
    res.json({ lastUpdated: null, total: 0, sources: {}, byGrade: { A: 0, B: 0, C: 0, D: 0, F: 0 } });
  }
});

app.get('/api/pipeline/case/:caseNumber', checkAuth, async (req, res) => {
  try {
    const data = await fs.readFile(PIPELINE_DATA_FILE, 'utf8');
    const jsonData = JSON.parse(data);
    attachPayoffs(jsonData.cases, await readPayoffInputs(), await readRecorderCache());
    const caseData = jsonData.cases.find(c => c.caseNumber === req.params.caseNumber);
    if (caseData) res.json(caseData);
    else res.status(404).json({ error: 'Case not found' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Tags on a MontCo card. Body: { caseNumbers: [...], tag, action: 'add' | 'remove' }.
// A card covers every case on its parcel, so the tag is applied to all of them.
app.post('/api/pipeline/tag', checkAuth, async (req, res) => {
  try {
    const caseNumbers = postedCaseNumbers(req.body || {});
    const tag = String((req.body || {}).tag || '').trim().toUpperCase().slice(0, 40);
    const action = (req.body || {}).action === 'remove' ? 'remove' : 'add';
    if (!caseNumbers.length || !tag) return res.status(400).json({ error: 'Missing fields' });
    await updateMontcoAnnotations(all => {
      for (const n of caseNumbers) {
        const a = all[n] || (all[n] = {});
        let tags = Array.isArray(a.userTags) ? a.userTags.filter(t => t !== tag) : [];
        if (action === 'add') tags.push(tag);
        a.userTags = tags;
      }
    });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Notes on a MontCo card. Body: { caseNumbers: [...], notes }.
app.post('/api/pipeline/notes', checkAuth, async (req, res) => {
  try {
    const caseNumbers = postedCaseNumbers(req.body || {});
    if (!caseNumbers.length) return res.status(400).json({ error: 'Missing caseNumbers' });
    const notes = String((req.body || {}).notes || '').slice(0, 20000);
    await updateMontcoAnnotations(all => {
      for (const n of caseNumbers) (all[n] || (all[n] = {})).userNotes = notes;
    });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---- MontCo Analyzer: saved deals ----
// One JSON object per deal, { savedAt, inputs, summary, caseNumbers }, keyed by deal id.
// A deal opened from a MontCo card carries that card's case numbers, which is how the
// card's Analyze button finds it again.
const ANALYZER_DEALS_FILE = path.join(CONFIG.outputDir, 'analyzer-deals.json');

async function readAnalyzerDeals() {
  try {
    return JSON.parse(await fs.readFile(ANALYZER_DEALS_FILE, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e; // an unreadable file must not be replaced by an empty one on the next save
  }
}

// Writes are serialized so two quick saves can't overwrite each other.
let analyzerDealsWrite = Promise.resolve();
function updateAnalyzerDeals(mutate) {
  const run = analyzerDealsWrite.then(async () => {
    const all = await readAnalyzerDeals();
    mutate(all);
    const tmp = ANALYZER_DEALS_FILE + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(all));
    await fs.rename(tmp, ANALYZER_DEALS_FILE);
  });
  analyzerDealsWrite = run.catch(() => {});
  return run;
}

const ANALYZER_DEAL_ID = /^[\w-]{1,80}$/;

app.use('/api/analyzer', (req, res, next) => {
  const tabs = tabsFor(req.headers['x-auth-token']);
  if (!tabs) return res.status(401).json({ error: 'Unauthorized' });
  if (!tabs.includes('montco')) return res.status(403).json({ error: 'No access to the MontCo Analyzer' });
  next();
});

app.get('/api/analyzer/deals', async (req, res) => {
  try {
    res.json({ deals: await readAnalyzerDeals() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/analyzer/deals/:id', async (req, res) => {
  try {
    const deal = req.body;
    if (!ANALYZER_DEAL_ID.test(req.params.id)) return res.status(400).json({ error: 'Bad deal id' });
    if (!deal || typeof deal !== 'object' || Array.isArray(deal) || typeof deal.inputs !== 'object') {
      return res.status(400).json({ error: 'Not a deal' });
    }
    if (JSON.stringify(deal).length > 300000) return res.status(413).json({ error: 'Deal is too large' });
    await updateAnalyzerDeals(all => { all[req.params.id] = deal; });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/analyzer/deals/:id', async (req, res) => {
  try {
    await updateAnalyzerDeals(all => { delete all[req.params.id]; });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Save the payoff inputs for one case and return the fresh estimate.
// Body: { recorderText, overrides: {"MTG 15325/2923": false}, otherLiens: [{name, amount}],
//         annualTaxes, rate, originalAmount, originationDate, additionalCosts }
app.post('/api/pipeline/payoff/:caseNumber', checkAuth, async (req, res) => {
  try {
    const caseNumber = req.params.caseNumber;
    const data = JSON.parse(await fs.readFile(PIPELINE_DATA_FILE, 'utf8'));
    const caseData = (data.cases || []).find(c => c.caseNumber === caseNumber);
    if (!caseData) return res.status(404).json({ error: 'Case not found' });

    const b = req.body || {};
    const str = (v, max) => (v == null ? '' : String(v)).slice(0, max);
    const inputs = {
      recorderText: str(b.recorderText, 200000),
      overrides: {},
      otherLiens: [],
      annualTaxes: str(b.annualTaxes, 20),
      rate: str(b.rate, 10),
      originalAmount: str(b.originalAmount, 20),
      originationDate: str(b.originationDate, 20),
      additionalCosts: str(b.additionalCosts, 20),
      updatedAt: new Date().toISOString()
    };
    if (b.overrides && typeof b.overrides === 'object') {
      for (const [k, v] of Object.entries(b.overrides).slice(0, 200)) inputs.overrides[str(k, 40)] = !!v;
    }
    if (Array.isArray(b.otherLiens)) {
      inputs.otherLiens = b.otherLiens.slice(0, 50)
        .map(l => ({ name: str(l && l.name, 120), amount: str(l && l.amount, 20) }))
        .filter(l => l.name || l.amount);
    }

    const all = await readPayoffInputs();
    all[caseNumber] = inputs;
    await writePayoffInputs(all);
    attachPayoffs(data.cases, all, await readRecorderCache());
    res.json(caseData);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/pipeline/clear', checkAuth, async (req, res) => {
  const files = [
    PIPELINE_DATA_FILE,
    path.join(CONFIG.outputDir, 'url-cache.json'),
    path.join(CONFIG.outputDir, 'montco-progress.json')
  ];
  const deleted = [];

  for (const file of files) {
    try {
      await fs.unlink(file);
      deleted.push(path.basename(file));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        return res.status(500).json({ error: error.message, file: path.basename(file) });
      }
    }
  }

  res.json({
    success: true,
    message: 'Pipeline data cleared',
    deleted
  });
});

let isPipelineScrapingInProgress = false;
let lastPipelineScrapeStatus = null;
let pipelineStopRequested = false; // set by the Stop button; polled by the scraper between cases
const pipelineShouldStop = () => pipelineStopRequested;

app.post('/api/pipeline/scrape', checkAuth, async (req, res) => {
  if (isPipelineScrapingInProgress) {
    return res.status(429).json({ error: 'Pipeline scrape already in progress', status: lastPipelineScrapeStatus });
  }
  if (isParcelMatchInProgress) {
    return res.status(429).json({ error: 'Parcel matching is running; try again when it finishes.' });
  }
  
  // Check if CSV exists
  try {
    await fs.access(CSV_FILE);
  } catch (e) {
    return res.status(400).json({ 
      error: 'No CSV file found. Please upload a CSV export from the Montgomery County court website first.',
      needsCsv: true
    });
  }
  
  const testMode = req.body.testMode === true;
  
  isPipelineScrapingInProgress = true;
  recorderRefresh.stopRequested = true; // one browser at a time: a running Recorder refresh yields
  pipelineStopRequested = false;
  lastPipelineScrapeStatus = { started: new Date().toISOString(), status: 'running', testMode };
  res.json({ message: testMode ? 'Test scrape started (10 cases)' : 'Pipeline scrape started', status: lastPipelineScrapeStatus });
  
  try {
    const options = {
      enableEnrichment: req.body.enableEnrichment !== false,
      maxCasesToEnrich: req.body.maxCasesToEnrich || 25,
      testMode: testMode,
      shouldStop: pipelineShouldStop
    };
    const cases = await runPipelineScraper(options);
    const grades = { A: 0, B: 0, C: 0, D: 0, F: 0 };
    const withAddress = cases.filter(c => c.propertyAddress).length;
    cases.forEach(c => grades[c.leadGrade || 'C']++);
    lastPipelineScrapeStatus = { completed: new Date().toISOString(), status: 'completed', casesFound: cases.length, withAddress, grades, testMode };
    if (!testMode) setImmediate(() => runRecorderRefresh('after scrape'));
  } catch (error) {
    lastPipelineScrapeStatus = error.code === 'SCRAPE_STOPPED'
      ? { completed: new Date().toISOString(), status: 'stopped', scrapedSoFar: error.scrapedSoFar || 0, testMode }
      : { completed: new Date().toISOString(), status: 'error', error: error.message };
  } finally {
    isPipelineScrapingInProgress = false;
    pipelineStopRequested = false;
  }
});

// Stop a running MontCo scrape. Workers finish the case they're on, progress is
// checkpointed, and the existing pipeline data is left untouched.
app.post('/api/pipeline/scrape/stop', checkAuth, (req, res) => {
  if (!isPipelineScrapingInProgress) {
    return res.json({ stopping: false, message: 'No scrape is running.' });
  }
  pipelineStopRequested = true;
  console.log('⏹️ Stop requested for MontCo scrape');
  res.json({ stopping: true });
});

app.get('/api/pipeline/scrape/status', checkAuth, (req, res) => {
  res.json({ inProgress: isPipelineScrapingInProgress, stopRequested: pipelineStopRequested, lastStatus: lastPipelineScrapeStatus });
});

// ---- Recorder of Deeds index (automatic, after each court scrape) ----
// Looks up each pipeline parcel that has an open case and hasn't been checked in
// two weeks, one at a time. Needs RECORDER_USER / RECORDER_PASS in the environment.
let recorderRefresh = { running: false, stopRequested: false, last: null, progress: null };

async function runRecorderRefresh(reason = 'manual') {
  if (recorderRefresh.running) return false;
  if (!montcoRecorder.hasCredentials()) {
    recorderRefresh.last = { status: 'skipped', reason: 'RECORDER_USER / RECORDER_PASS not set', at: new Date().toISOString() };
    return false;
  }
  recorderRefresh = { running: true, stopRequested: false, last: recorderRefresh.last, progress: { started: new Date().toISOString(), reason } };
  try {
    const data = JSON.parse(await fs.readFile(PIPELINE_DATA_FILE, 'utf8'));
    console.log(`📚 Recorder refresh (${reason}) starting`);
    const result = await montcoRecorder.refreshRecorderIndex({
      cases: data.cases || [],
      shouldStop: () => recorderRefresh.stopRequested,
      onProgress: (p) => { recorderRefresh.progress = { ...recorderRefresh.progress, ...p }; }
    });
    if (result.resolutionChecked > 0) {
      const tmp = PIPELINE_DATA_FILE + '.recorder.tmp';
      await fs.writeFile(tmp, JSON.stringify(data, null, 2));
      await fs.rename(tmp, PIPELINE_DATA_FILE);
      console.log(`📚 Saved ${result.corrected} parcel correction(s) from ${result.resolutionChecked} Recorder resolution check(s)`);
    }
    recorderRefresh.last = { status: recorderRefresh.stopRequested ? 'stopped' : 'completed', ...result, reason, at: new Date().toISOString() };
    console.log(`📚 Recorder refresh done: ${result.checked} checked, ${result.failed} failed`);
  } catch (e) {
    recorderRefresh.last = { status: 'error', error: e.message, reason, at: new Date().toISOString() };
    console.log(`📚 Recorder refresh failed: ${e.message}`);
  } finally {
    recorderRefresh.running = false;
    recorderRefresh.progress = null;
  }
  return true;
}

app.post('/api/pipeline/recorder-refresh', checkAuth, (req, res) => {
  if (recorderRefresh.running) return res.json({ started: false, message: 'Already running', state: recorderRefresh });
  if (isPipelineScrapingInProgress) return res.status(429).json({ error: 'Court scrape is running; the Recorder refresh starts after it.' });
  if (!montcoRecorder.hasCredentials()) return res.status(400).json({ error: 'RECORDER_USER / RECORDER_PASS are not set on the server.' });
  runRecorderRefresh('manual');
  res.json({ started: true });
});

app.post('/api/pipeline/recorder-refresh/stop', checkAuth, (req, res) => {
  recorderRefresh.stopRequested = true;
  res.json({ stopping: recorderRefresh.running });
});

app.get('/api/pipeline/recorder-refresh/status', checkAuth, (req, res) => {
  res.json({ configured: montcoRecorder.hasCredentials(), ...recorderRefresh });
});

// ---- Montco court session (Cloudflare/Turnstile gate) ----
// courtsapp.montcopa.org gates search + case-detail pages behind a Turnstile
// "verify you are human" check that headless Chromium can't clear. The check is
// solved once in a local visible browser (node scrapers/montco-courts.js --login),
// and the resulting session cookies are uploaded here for the headless scrape to replay.
app.get('/api/montco/session', checkAuth, async (req, res) => {
  try {
    const s = JSON.parse(await fs.readFile(MONTCO_SESSION_FILE, 'utf8'));
    const savedAt = s.savedAt || null;
    const ageHours = savedAt
      ? Math.round((Date.now() - new Date(savedAt).getTime()) / 36e5 * 10) / 10
      : null;
    // Never return cookie values — just enough to confirm a session is present/fresh.
    res.json({ exists: true, savedAt, ageHours, cookieCount: Array.isArray(s.cookies) ? s.cookies.length : 0 });
  } catch (e) {
    res.json({ exists: false });
  }
});

app.post('/api/montco/session', checkAuth, async (req, res) => {
  const b = req.body || {};
  let cookies = Array.isArray(b.cookies) ? b.cookies : null;

  const mkCookie = (name, value) => ({
    name, value,
    domain: 'courtsapp.montcopa.org', path: '/',
    httpOnly: true, secure: true, sameSite: 'Lax'
  });

  // Convenience inputs from the browser paste box:
  //  - sessionId:   just the ASP.NET_SessionId value
  //  - cookieString: a raw "name=value; name2=value2" string (multiple cookies)
  if (!cookies && typeof b.sessionId === 'string' && b.sessionId.trim()) {
    cookies = [mkCookie('ASP.NET_SessionId', b.sessionId.trim())];
  }
  if (!cookies && typeof b.cookieString === 'string' && b.cookieString.trim()) {
    // Accept either the raw value copied from Request Headers or a full
    // "Cookie: ..." line copied from DevTools.
    const cookieString = b.cookieString.trim().replace(/^cookie\s*:\s*/i, '');
    cookies = cookieString.split(';').map(part => {
      const i = part.indexOf('=');
      if (i < 0) return null;
      const name = part.slice(0, i).trim();
      const value = part.slice(i + 1).trim();
      return name ? mkCookie(name, value) : null;
    }).filter(Boolean);
  }

  if (!cookies || cookies.length === 0) {
    return res.status(400).json({ error: 'Provide "sessionId", "cookieString", or a non-empty "cookies" array' });
  }
  const session = {
    savedAt: b.savedAt || new Date().toISOString(),
    userAgent: b.userAgent || '',
    cookies
  };
  try {
    await ensureDataDir();
    await fs.writeFile(MONTCO_SESSION_FILE, JSON.stringify(session, null, 2));
    res.json({ success: true, cookieCount: session.cookies.length, savedAt: session.savedAt });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/montco/session', checkAuth, async (req, res) => {
  try {
    await fs.unlink(MONTCO_SESSION_FILE);
    res.json({ success: true });
  } catch (e) {
    if (e.code === 'ENOENT') return res.json({ success: true, note: 'no session present' });
    res.status(500).json({ error: e.message });
  }
});

// Find parcels for cases with no parcel number and audit earlier parcel matches for
// property-location / owner-mailing-address contamination. Uses stored cases only.
let isParcelMatchInProgress = false;
let lastParcelMatchStatus = null;

app.post('/api/pipeline/match-parcels', checkAuth, async (req, res) => {
  if (isParcelMatchInProgress) {
    return res.status(429).json({ error: 'Parcel matching is already running.', status: lastParcelMatchStatus });
  }
  if (isPipelineScrapingInProgress) {
    return res.status(429).json({ error: 'A scrape is running; try again when it finishes.' });
  }
  if (recorderRefresh.running) {
    return res.status(429).json({ error: 'Recorder refresh is running; try again when it finishes.' });
  }

  let pipeline;
  try {
    pipeline = JSON.parse(await fs.readFile(PIPELINE_DATA_FILE, 'utf8'));
  } catch (e) {
    return res.status(404).json({ error: 'No pipeline data found.' });
  }

  // No CSV parcel number, or one we matched before (re-run picks up layer updates).
  // Only defendant-sourced addresses: a parcel-sourced address needs no matching.
  const targets = (pipeline.cases || []).filter(c =>
    c.propertyAddress &&
    (!c.parcelNumber || c.parcelMatch) &&
    (c.addressSource === 'defendant' || c.addressSource === 'defendant-fallback' || c.addressSource === 'parcel-match')
  );

  isParcelMatchInProgress = true;
  lastParcelMatchStatus = {
    status: 'running', started: new Date().toISOString(),
    total: targets.length, processed: 0, matched: 0, addressOnly: 0, unmatched: 0,
    suspicious: 0, repaired: 0, reverted: 0, errors: 0
  };
  res.json({ done: false, message: `Matching and auditing ${targets.length} cases`, status: lastParcelMatchStatus });

  (async () => {
    try {
      const CONCURRENCY = 5;
      const saveCheckpoint = async () => {
        pipeline.lastUpdated = new Date().toISOString();
        const tmp = PIPELINE_DATA_FILE + '.parcel-match.tmp';
        await fs.writeFile(tmp, JSON.stringify(pipeline, null, 2));
        await fs.rename(tmp, PIPELINE_DATA_FILE);
      };
      const countyParcelCache = new Map();
      const countyMatchFor = (parcel) => {
        const key = String(parcel || '').replace(/\D/g, '');
        if (!countyParcelCache.has(key)) countyParcelCache.set(key, lookupParcelById(parcel));
        return countyParcelCache.get(key);
      };
      let pendingChanges = 0;
      for (let i = 0; i < targets.length; i += CONCURRENCY) {
        let chunkChanges = 0;
        let chunkRepaired = false;
        await Promise.all(targets.slice(i, i + CONCURRENCY).map(async (c) => {
          // Owner-confirmed cases are settled. Don't look them up again: their address is now the
          // parcel layer's own spelling. Audit them directly by parcel ID so a stored owner-mailing
          // city/ZIP can be repaired without trying to parse or rematch that spelling.
          if (c.addressSource === 'parcel-match') {
            try {
              const countyMatch = await countyMatchFor(c.parcelNumber);
              if (countyMatch) {
                const audit = await repairHybridLocation(c, countyMatch);
                if (audit.suspicious) lastParcelMatchStatus.suspicious++;
                if (audit.repaired) {
                  applyParcelMatch(c, audit.match);
                  lastParcelMatchStatus.repaired++;
                  chunkChanges++;
                  chunkRepaired = true;
                } else if (audit.reverted) {
                  applyParcelMatch(c, audit.match);
                  lastParcelMatchStatus.reverted++;
                  chunkChanges++;
                  chunkRepaired = true;
                }
              }
              c.parcelMatchStatus = 'owner';
              lastParcelMatchStatus.matched++;
            } catch (e) {
              // Preserve the earlier confirmed parcel and address if the audit service is unavailable.
              lastParcelMatchStatus.errors++;
            }
            lastParcelMatchStatus.processed++;
            return;
          }
          try {
            const match = await matchParcelByAddress({
              street: c.propertyAddress,
              city: c.propertyCity,
              zip: c.propertyZip,
              defendant: c.defendant
            });
            const applied = applyParcelMatch(c, match);
            if (match?.locationCorrection) {
              lastParcelMatchStatus.suspicious++;
              lastParcelMatchStatus.repaired++;
            }
            if (applied === 'owner') lastParcelMatchStatus.matched++;
            else if (applied === 'address') lastParcelMatchStatus.addressOnly++;
            else lastParcelMatchStatus.unmatched++;
            chunkChanges++;
          } catch (e) {
            // Leave any earlier match in place; only the status says this check failed.
            c.parcelMatchStatus = 'error';
            lastParcelMatchStatus.errors++;
          }
          lastParcelMatchStatus.processed++;
        }));
        // A repair is durable as soon as its small batch completes, so a later
        // service restart cannot discard the entire audit.
        pendingChanges += chunkChanges;
        if (chunkRepaired || pendingChanges >= 25) {
          await saveCheckpoint();
          pendingChanges = 0;
        }
      }

      lastParcelMatchStatus.phase = 'postal-city';
      const postalResult = await normalizePostalCities({
        cases: pipeline.cases || [],
        onlyPending: true,
        onProgress: (p) => {
          lastParcelMatchStatus.postalTotal = p.total;
          lastParcelMatchStatus.postalProcessed = p.processed;
          lastParcelMatchStatus.postalVerified = p.verified;
          lastParcelMatchStatus.postalChanged = p.changed;
          lastParcelMatchStatus.postalFailed = p.failed;
          lastParcelMatchStatus.postalStep = p.step;
        },
        onCheckpoint: saveCheckpoint
      });
      lastParcelMatchStatus.postalTotal = postalResult.total;
      lastParcelMatchStatus.postalProcessed = postalResult.processed;
      lastParcelMatchStatus.postalVerified = postalResult.verified;
      lastParcelMatchStatus.postalChanged = postalResult.changed;
      lastParcelMatchStatus.postalFailed = postalResult.failed;
      lastParcelMatchStatus.reverted += postalResult.hybridReverted;

      await saveCheckpoint();

      lastParcelMatchStatus.status = 'completed';
      lastParcelMatchStatus.completed = new Date().toISOString();
      const s = lastParcelMatchStatus;
      console.log(`[match-parcels] ✓ ${s.total} cases: ${s.matched} owner-confirmed, ${s.addressOnly} address-only, ${s.repaired} addresses repaired, ${s.reverted} bad repairs rolled back, ${s.postalChanged || 0} postal cities normalized, ${s.unmatched} no match, ${s.errors} errors`);
    } catch (error) {
      lastParcelMatchStatus.status = 'error';
      lastParcelMatchStatus.error = error.message;
      lastParcelMatchStatus.completed = new Date().toISOString();
      console.error('[match-parcels] error:', error);
    } finally {
      isParcelMatchInProgress = false;
    }
  })();
});

app.get('/api/pipeline/match-parcels/status', checkAuth, (req, res) => {
  res.json({ inProgress: isParcelMatchInProgress, status: lastParcelMatchStatus });
});

app.get('/api/pipeline/export/xlsx', async (req, res) => {
  if (!isAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const [sourceCsv, pipelineData] = await Promise.all([
      fs.readFile(CSV_FILE, 'utf8'),
      fs.readFile(PIPELINE_DATA_FILE, 'utf8')
    ]);
    const pipeline = JSON.parse(pipelineData);
    const { buffer } = await buildUpdatedMontcoWorkbook(sourceCsv, pipeline.cases);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=montco-cases-updated.xlsx');
    res.send(buffer);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============== CAMDEN COUNTY PIPELINE API ==============

async function readAnnotations(county = CAMDEN) {
  try {
    const raw = await fs.readFile(county.annotationsFile, 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    if (e.code === 'ENOENT') return {}; // File doesn't exist yet, that's fine
    console.error('⚠️ Annotations file corrupted or unreadable:', e.message);
    throw e; // Don't return {} — caller must not overwrite with empty data
  }
}

async function writeAnnotations(annotations, county = CAMDEN) {
  await ensureDataDir();
  // Write to temp file first, then rename atomically to avoid corruption on partial writes
  const tmp = county.annotationsFile + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(annotations, null, 2));
  await fs.rename(tmp, county.annotationsFile);
}

function pushScoreHistory(caseObj, annotations) {
  if (typeof caseObj.sellerScore !== 'number') return;
  const key = caseObj.instrumentNumber;
  if (!annotations[key]) annotations[key] = {};
  if (!Array.isArray(annotations[key].scoreHistory)) annotations[key].scoreHistory = [];
  const history = annotations[key].scoreHistory;
  const last = history[history.length - 1];
  if (!last || last.score !== caseObj.sellerScore) {
    history.push({ score: caseObj.sellerScore, grade: caseObj.sellerGrade || '', date: new Date().toISOString() });
    if (history.length > 20) annotations[key].scoreHistory = history.slice(-20);
  }
}

// ---- Parcel-keyed enrichment cache ----
// Enrichment fields that are tied to the physical parcel (not the filing).
const CAMDEN_ENRICH_FIELDS = [
  'propertyAddress', 'assessedValue', 'landValue', 'improvementValue',
  'buildingDesc', 'yearConstructed', 'lastSalePrice', 'lastSaleDate',
  'propertyClass', 'ownerOfRecord', 'dwellingUnits', 'uspsTown', 'uspsZip', 'uspsVersion', 'munCode',
  'enrichmentSource', 'enrichedAt'
];

// Identity of a parcel: town + block + lot. Same property = same key regardless of CSV/filing.
function camdenParcelKey(c) {
  const town = String(c.town || '').trim().toLowerCase();
  const block = String(c.block || '').trim();
  const lot = String(c.lot || '').trim();
  if (!town || !block || !lot) return null;
  return `${town}|${block}|${lot}`;
}

async function readEnrichCache(county = CAMDEN) {
  return readJsonFileSafe(county.enrichCacheFile, {});
}

async function writeEnrichCache(cache, county = CAMDEN) {
  await ensureDataDir();
  const tmp = county.enrichCacheFile + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(cache, null, 2));
  await fs.rename(tmp, county.enrichCacheFile);
}

// Store each resolved case's enrichment into the cache, keyed by parcel. Deduped: one entry per parcel.
async function updateEnrichCache(cases, county = CAMDEN) {
  const cache = await readEnrichCache(county);
  let changed = false;
  for (const c of cases || []) {
    if (!c.propertyAddress) continue; // only cache successfully-resolved parcels
    const key = camdenParcelKey(c);
    if (!key) continue;
    const entry = {};
    for (const f of CAMDEN_ENRICH_FIELDS) {
      if (c[f] !== undefined && c[f] !== null) entry[f] = c[f];
    }
    cache[key] = entry;
    changed = true;
  }
  if (changed) await writeEnrichCache(cache, county);
  return cache;
}

// Fill in enrichment on cases that don't have an address yet, from the parcel cache.
// Returns the number of cases restored.
function restoreFromEnrichCache(cases, cache) {
  let restored = 0;
  for (const c of cases || []) {
    if (c.propertyAddress) continue; // already enriched in this dataset
    const key = camdenParcelKey(c);
    if (!key) continue;
    const entry = cache[key];
    if (!entry || !entry.propertyAddress) continue;
    for (const f of CAMDEN_ENRICH_FIELDS) {
      if (entry[f] !== undefined && entry[f] !== null) c[f] = entry[f];
    }
    restored++;
  }
  return restored;
}

app.post(COUNTY_API + '/manual-address', checkAuth, async (req, res) => {
  const county = countyOf(req);
    try {
      const { instrumentNumber, address } = req.body;
      if (!instrumentNumber || !address) return res.status(400).json({ error: 'Missing fields' });

      const raw = await fs.readFile(county.dataFile, 'utf8');
      const data = JSON.parse(raw);

      const found = data.cases.find(c => c.instrumentNumber === instrumentNumber);
      if (!found) return res.status(404).json({ error: 'Case not found' });

      found.propertyAddress = address;
      found.enrichmentSource = 'Manual entry';
      found.enrichedAt = new Date().toISOString();
      const annForAddr = await readAnnotations(county);
      pushScoreHistory(found, annForAddr);
      Object.assign(found, scoreCamdenCase(found));

      await fs.writeFile(county.dataFile, JSON.stringify(data, null, 2));
      await writeAnnotations(annForAddr, county);
      await updateEnrichCache([found], county);
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

app.post(COUNTY_API + '/tag', checkAuth, async (req, res) => {
  const county = countyOf(req);
  try {
    const { instrumentNumber, tag, action } = req.body;
    if (!instrumentNumber || !tag) return res.status(400).json({ error: 'Missing fields' });
    if (county.hasLog && action !== 'remove' && ['PURSUE', 'PASS'].includes(String(tag).toUpperCase())) {
      return res.status(400).json({ error: `Pursue is set in the ${county.label} Log. Use "+ Log" on the card, then move it there. (Type PASS to pass it straight into the log.)` });
    }
    if (county.hasLog && String(tag).toUpperCase() === 'TRACK' && await camdenLogPropertyLinked(instrumentNumber, county)) {
      return res.status(400).json({ error: `This property is in the ${county.label} Log, so TRACK follows its table there (Continue to Track).` });
    }
    const annotations = await readAnnotations(county);
    if (!annotations[instrumentNumber]) annotations[instrumentNumber] = {};
    // Migrate old single userTag to array
    let tags = Array.isArray(annotations[instrumentNumber].userTags)
      ? [...annotations[instrumentNumber].userTags]
      : (annotations[instrumentNumber].userTag ? [annotations[instrumentNumber].userTag] : []);
    delete annotations[instrumentNumber].userTag;
    if (action === 'remove') {
      tags = tags.filter(t => t !== tag);
    } else {
      if (!tags.includes(tag)) tags.push(tag);
    }
    annotations[instrumentNumber].userTags = tags;
    await writeAnnotations(annotations, county);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post(COUNTY_API + '/notes', checkAuth, async (req, res) => {
  const county = countyOf(req);
  try {
    const { instrumentNumber, notes } = req.body;
    if (!instrumentNumber) return res.status(400).json({ error: 'Missing instrumentNumber' });
    const annotations = await readAnnotations(county);
    if (!annotations[instrumentNumber]) annotations[instrumentNumber] = {};
    annotations[instrumentNumber].userNotes = notes || '';
    await writeAnnotations(annotations, county);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Record that a case's court filings were pulled into the PROPERTIES folder by the Court
// Docs Helper (which runs on the owner's PC; the page relays its result here).
app.post(COUNTY_API + '/court-docs', checkAuth, async (req, res) => {
  const county = countyOf(req);
  try {
    const { instrumentNumber, fileCount, property } = req.body || {};
    if (!instrumentNumber) return res.status(400).json({ error: 'Missing instrumentNumber' });
    const annotations = await readAnnotations(county);
    if (!annotations[instrumentNumber]) annotations[instrumentNumber] = {};
    const courtDocs = {
      pulledAt: new Date().toISOString(),
      fileCount: Math.max(0, parseInt(fileCount, 10) || 0),
      property: String(property || '').slice(0, 160)
    };
    const ann = annotations[instrumentNumber];
    ann.courtDocs = courtDocs;
    // Tag the card too, so pulled cases can be filtered. The owner removes the tag by hand
    // after a deep dive; a later pull puts it back.
    const tags = Array.isArray(ann.userTags) ? [...ann.userTags] : (ann.userTag ? [ann.userTag] : []);
    delete ann.userTag;
    const inLog = county.hasLog && await camdenLogPropertyLinked(instrumentNumber, county);
    if (!inLog && !tags.includes('DOCS PULLED')) tags.push('DOCS PULLED');
    ann.userTags = tags;
    await writeAnnotations(annotations, county);
    res.json({ success: true, courtDocs, userTags: tags });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Upload Camden County CSV
app.post(COUNTY_API + '/upload-csv', checkAuth, async (req, res) => {
  const county = countyOf(req);
  try {
    const { csvData, filename } = req.body;
    if (!csvData) return res.status(400).json({ error: 'No CSV data provided' });

    // Parse and validate
    let parsed;
    try {
      parsed = county.parseCSV(csvData);
    } catch (e) {
      return res.status(400).json({ error: `CSV parsing error: ${e.message}` });
    }

    // Save raw CSV
    await ensureDataDir();
    await fs.writeFile(county.csvFile, csvData, 'utf8');

    // Merge court status + enrichment data from existing file for cases that already exist
    const existingData = await readJsonFileSafe(county.dataFile, null);
    if (existingData && Array.isArray(existingData.cases)) {
      // Capture any already-resolved parcels from the live file into the persistent
      // cache before we overwrite it — protects work done before this cache existed.
      await updateEnrichCache(existingData.cases, county);
      const existingByInstrument = new Map(existingData.cases.map(c => [c.instrumentNumber, c]));
      const importMeta = parsed.importMetadata || {};
      const hasCourtStatusColumn = importMeta.hasCourtStatusColumn === true;
      const hasCourtDocketColumn = importMeta.hasCourtDocketColumn === true;
      const courtFields = [
        'courtStatus', 'courtStatusRaw', 'courtStatusNote', 'courtDocketNumber',
        'courtDisposition', 'courtCaseType', 'courtCaseCaption', 'courtFiledDate',
        'courtDispositionDate', 'courtCaseActions', 'courtCaseActionsText',
        'courtCaseActionCount', 'courtLatestActionText', 'courtLatestActionDate', 'courtActionChanged', 'courtMatchScore',
        'courtCheckedAt'
      ];
      const enrichmentFields = [
        'propertyAddress', 'assessedValue', 'landValue', 'improvementValue',
        'buildingDesc', 'yearConstructed', 'lastSalePrice', 'lastSaleDate',
        'propertyClass', 'ownerOfRecord', 'dwellingUnits'
      ];
      parsed.cases = parsed.cases.map(c => {
        const existing = existingByInstrument.get(c.instrumentNumber);
        if (!existing) return c;
        const merged = { ...c };
        const uploadedCourtStatus = String(c.courtStatus || '').trim();
        const uploadedCourtDocket = String(c.courtDocketNumber || '').trim();

        for (const field of [...courtFields, ...enrichmentFields]) {
          if (field === 'courtStatus' && hasCourtStatusColumn) continue;
          if (field === 'courtStatusNote' && hasCourtStatusColumn) continue;
          if (field === 'courtDocketNumber' && hasCourtDocketColumn) continue;
          if (existing[field] !== undefined && existing[field] !== null && existing[field] !== '') {
            merged[field] = existing[field];
          }
        }

        if (hasCourtStatusColumn) {
          merged.courtStatus = uploadedCourtStatus ? uploadedCourtStatus.toUpperCase() : '';
          merged.courtStatusNote = uploadedCourtStatus ? `MANUAL_CSV_OVERRIDE:${merged.courtStatus}` : '';
        }
        if (hasCourtDocketColumn) {
          merged.courtDocketNumber = uploadedCourtDocket;
        }

        return merged;
      });
    }

    // Restore resolved addresses from the persistent parcel cache. This is keyed by
    // parcel (town|block|lot), so it works no matter which CSV was uploaded last —
    // unlike the instrumentNumber merge above, which only covers the previous CSV.
    const enrichCache = await readEnrichCache(county);
    const restoredCount = restoreFromEnrichCache(parsed.cases, enrichCache);
    if (restoredCount > 0) {
      parsed.cases = parsed.cases.map(c => (c.propertyAddress ? scoreCamdenCase(c) : c));
    }

    // A new CSV doesn't reset when the court statuses were last checked.
    if (existingData && existingData.courtLastCheckedAt) parsed.courtLastCheckedAt = existingData.courtLastCheckedAt;

    // Save parsed JSON
    await fs.writeFile(county.dataFile, JSON.stringify(parsed, null, 2));

    res.json({
      success: true,
      filename: filename || `${county.key}-lis-pendens.csv`,
      totalRows: parsed.totalRows,
      uniqueCases: parsed.totalCases,
      addressesRestoredFromCache: restoredCount,
      droppedGovernmentRows: (parsed.importMetadata || {}).droppedGovernmentRows || 0,
      summary: parsed.summary
    });
  } catch (error) {
    console.error(`${county.label} CSV upload error:`, error);
    res.status(500).json({ error: error.message });
  }
});

// Check Camden CSV status
app.get(COUNTY_API + '/csv-status', checkAuth, async (req, res) => {
  const county = countyOf(req);
  try {
    const stats = await fs.stat(county.dataFile);
    const content = await fs.readFile(county.dataFile, 'utf8');
    const data = JSON.parse(content);
    res.json({
      exists: true,
      caseCount: data.totalCases,
      lastModified: stats.mtime,
      // When the CSV was uploaded (lastModified also moves on every tag or note save).
      uploadedAt: data.processedAt || null,
      courtLastCheckedAt: data.courtLastCheckedAt || null,
      summary: data.summary,
      enrichmentSummary: data.enrichmentSummary || null
    });
  } catch (error) {
    res.json({ exists: false });
  }
});

// Get Camden pipeline data
// Map coordinates for the Camden cards, keyed by instrument number (see coordsHandler).
const countyCoordsHandlers = Object.fromEntries(Object.values(PIPELINE_COUNTIES).map(cfg => [cfg.key, coordsHandler({
  label: cfg.key,
  dataFile: cfg.dataFile,
  cacheFile: cfg.coordsFile,
  lookup: cfg.coordsLookup || camdenCoords,
  idOf: c => c.instrumentNumber
})]));
app.get(COUNTY_API + '/coords', checkAuth, (req, res) => countyCoordsHandlers[countyOf(req).key](req, res));

app.get(COUNTY_API, checkAuth, async (req, res) => {
  const county = countyOf(req);
  try {
    if (county.hasLog) { try { await cleanCamdenCardTagsOnce(county); } catch (e) { console.warn(`${county.label} card tag cleanup failed:`, e.message); } }
    const content = await fs.readFile(county.dataFile, 'utf8');
    const data = JSON.parse(content);
    const annotations = await readAnnotations(county);
    let logIndex = {};
    if (county.hasLog) { try { logIndex = await camdenLogCaseIndex(county); } catch (e) { console.warn(`${county.label} Log index failed:`, e.message); } }
    let phlSale = null, phlMortgages = null;
    if (county.isPhilly) {
      try { phlSale = (await phillySheriffByParcel()).on; } catch (e) { console.warn('Philadelphia sheriff list read failed:', e.message); }
      try { phlMortgages = await phillyMortgages.snapshot(PHILLY_MORTGAGES_FILE); } catch (e) { console.warn('Philadelphia mortgages read failed:', e.message); }
    }
    let cases = (data.cases || []).map(c => {
      if (phlSale && c.opa && c.opa.parcel) c = philly.withSheriffListing(c, phlSale.get(String(c.opa.parcel)));
      if (phlMortgages && c.opa && c.opa.parcel) {
        const mortgages = phillyMortgages.summarize(phlMortgages, c.opa.parcel, { marketValue: c.opa.marketValue, complaint: phillyComplaintOf(c) });
        if (mortgages) c = Object.assign({}, c, { phl: Object.assign({}, c.phl || {}, { mortgages }) });
      }
      const scored = county.isPhilly ? philly.finishPhillyScore(scoreCamdenCase(c)) : scoreCamdenCase(c);
      const inLog = logIndex[c.instrumentNumber] || null;
      const ann = annotations[c.instrumentNumber] || {};
      // Migrate old single userTag to array
      let userTags = Array.isArray(ann.userTags) ? ann.userTags
        : (ann.userTag ? [ann.userTag] : (c.userTag ? [c.userTag] : []));
      return {
        ...scored,
        defendantKey: ownerDefendantKey(c.primaryDefendant),
        userTags,
        userNotes: ann.userNotes ?? c.userNotes ?? '',
        courtDocs: ann.courtDocs || null,
        scoreHistory: ann.scoreHistory ?? c.scoreHistory ?? [],
        log: inLog
      };
    });

    // Filters
    if (req.query.plaintiffType) {
      cases = cases.filter(c => c.plaintiffType === req.query.plaintiffType.toUpperCase());
    }
    if (req.query.defendantType) {
      cases = cases.filter(c => c.defendantType === req.query.defendantType.toUpperCase());
    }
    const townFilters = []
      .concat(req.query.town || [])
      .flatMap(value => String(value).split(','))
      .map(value => value.trim().toUpperCase())
      .filter(Boolean);
    if (townFilters.length) {
      const townSet = new Set(townFilters);
      cases = cases.filter(c => townSet.has(String(c.town || '').trim().toUpperCase()));
    }
    if (req.query.hasAddress === 'true') {
      cases = cases.filter(c => c.propertyAddress);
    } else if (req.query.hasAddress === 'false') {
      cases = cases.filter(c => !c.propertyAddress);
    }

    // Sort
    const sortBy = req.query.sortBy || 'daysSinceFiling';
    const sortOrder = req.query.sortOrder === 'asc' ? 1 : -1;
    cases.sort((a, b) => {
      if (sortBy === 'sellerScore') return ((a.sellerScore || 0) - (b.sellerScore || 0)) * sortOrder;
      if (sortBy === 'daysSinceFiling') return ((a.daysSinceFiling || 0) - (b.daysSinceFiling || 0)) * sortOrder;
      if (sortBy === 'assessedValue') return ((a.assessedValue || 0) - (b.assessedValue || 0)) * sortOrder;
      if (sortBy === 'town') return (a.town || '').localeCompare(b.town || '') * sortOrder;
      return 0;
    });

    res.json({
      lastUpdated: data.processedAt,
      courtLastCheckedAt: data.courtLastCheckedAt || null,
      totalCases: cases.length,
      summary: data.summary,
      enrichmentSummary: data.enrichmentSummary || null,
      cases
    });
  } catch (error) {
    if (error.code === 'ENOENT') {
      res.json({ lastUpdated: null, totalCases: 0, summary: {}, cases: [] });
    } else {
      res.status(500).json({ error: error.message });
    }
  }
});

// ============== COUNTY LOGS (team property tracker) ==============
// Camden Log and Burlington Log: same code and team, one store per county
// (PIPELINE_COUNTIES[key].logStore), under /api/<county>/log, so each county's access check applies.
// The site password is shared, so each person also picks who they are (GC, BC, GL).
// Everyone can do everything. TRACKER_PINS (e.g. "GC:1234") is optional: a person
// listed there must enter their PIN. Names and dates on every entry are stamped here.
const TRACKER_USERS = (process.env.TRACKER_USERS || 'GC,BC,GL').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
// Sign-off, assumptions, columns, import and delete. Everyone unless narrowed by TRACKER_REVIEWERS.
const TRACKER_REVIEWERS = process.env.TRACKER_REVIEWERS
  ? process.env.TRACKER_REVIEWERS.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
  : TRACKER_USERS.slice();
// Only these people sign off, and only signed-off properties enter Pursue, Track, Pass or
// Under Contract. Default GC and BC; change with TRACKER_SIGNERS="GC,BC".
const TRACKER_SIGNERS = (process.env.TRACKER_SIGNERS || 'GC,BC').split(',').map(s => s.trim().toUpperCase()).filter(u => TRACKER_USERS.includes(u));
const TRACKER_PINS = Object.fromEntries((process.env.TRACKER_PINS || '').split(',')
  .map(pair => pair.split(':').map(s => s.trim()))
  .filter(([u, pin]) => u && pin)
  .map(([u, pin]) => [u.toUpperCase(), pin]));

// The NJ Logs' team. Philadelphia (openLog) has no members: every request is ADMIN,
// with every right (sign-off, delete, columns, settings).
const NJ_TEAM = { open: false, users: TRACKER_USERS, reviewers: TRACKER_REVIEWERS, signers: TRACKER_SIGNERS, pins: TRACKER_PINS };
const OPEN_TEAM = { open: true, users: ['ADMIN'], reviewers: ['ADMIN'], signers: ['ADMIN'], pins: {} };
function teamOf(county) { return county && county.openLog ? OPEN_TEAM : NJ_TEAM; }

function samePin(a, b) {
  const x = Buffer.from(String(a || '')); const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Resolves who is making a log request, or an { error, status } to send back.
function trackerIdentity(user, pin, team = NJ_TEAM) {
  if (team.open) return { user: team.users[0], reviewer: true };
  user = String(user || '').trim().toUpperCase();
  if (!team.users.includes(user)) return { error: 'Pick who you are first', status: 401 };
  const reviewer = team.reviewers.includes(user);
  const needed = team.pins[user];
  if (needed && !samePin(pin, needed)) return { error: 'Wrong PIN', status: 401 };
  return { user, reviewer };
}

function requireTracker(req, res, next) {
  const team = teamOf(countyOf(req));
  const who = trackerIdentity(req.headers['x-tracker-user'], req.headers['x-tracker-pin'], team);
  if (who.error) return res.status(who.status).json({ error: who.error });
  req.tracker = who;
  req.team = team;
  next();
}
function requireSigner(req, res, next) {
  if (!req.tracker || !req.team.signers.includes(req.tracker.user)) return res.status(403).json({ error: `Only ${req.team.signers.join(' or ')} can sign off` });
  next();
}
function requireReviewer(req, res, next) {
  if (!req.tracker || !req.tracker.reviewer) return res.status(403).json({ error: `Only ${req.team.reviewers.join(' and ')} can do that` });
  next();
}

// Camden cases with the same corrected case type the Pipeline cards show: the court
// case type (e.g. a tax foreclosure) or the plaintiff (e.g. a tax lien fund) can
// override the type in the clerk's file.
async function readCamdenCasesForLog(county = CAMDEN) {
  const data = await readJsonFileSafe(county.dataFile, null);
  return ((data && data.cases) || []).map(c => {
    const type = classifyCourtCaseType(c.courtCaseType) || classifyPlaintiff(c.primaryPlaintiff);
    return type && type !== c.plaintiffType ? { ...c, plaintiffType: type } : c;
  });
}

async function camdenCourtMatcher(county = CAMDEN) {
  return buildCaseMatcher(await readCamdenCasesForLog(county));
}

function withCourt(p, match) {
  const c = match(p);
  return { ...p, court: courtSummary(c, !p.caseLink) };
}

// Copies sheriff sale dates and upset prices from the Sheriff Sales (CivilView) data
// onto matching log properties. Reads first and only writes the log when something
// actually changed, so it is cheap to run on every page load.
async function syncCamdenLogSheriffSales(county = CAMDEN) {
  const sheriff = await readJsonFileSafe(DATA_FILE, null);
  const listings = (sheriff && sheriff.properties) || [];
  // Sales that left the open list (buy back, bankruptcy, cancelled, ...). The open
  // list wins when a property is on both.
  const offList = (await resolvedSheriffOutcomes(county)).map(o => ({
    county: county.label, courtCase: o.courtCase, address: o.street, city: o.city,
    salesDate: o.salesDate, debtAmount: o.upset, status: o.currentStatus || o.outcome.status, plaintiff: o.plaintiff,
    sheriffNumber: o.sheriffNumber, detailUrl: o.detailUrl,
    outcome: o.outcome.key, outcomeLabel: o.outcome.label, outcomeDate: o.outcome.date
  }));
  if (!listings.length && !offList.length) return 0;
  const matchOpen = buildSheriffMatcher(listings, county.key);
  const matchOff = buildSheriffMatcher(offList, county.key);
  const matchSheriff = (p, docket) => matchOpen(p, docket) || matchOff(p, docket);
  const matchCase = await camdenCourtMatcher(county);
  const needsSync = p => {
    const c = matchCase(p);
    const found = matchSheriff(p, c && c.courtDocketNumber);
    return !!found && syncSheriffListing(JSON.parse(JSON.stringify(p)), found);
  };
  if (!Object.values((await county.logStore.read()).properties).some(needsSync)) return 0;
  return county.logStore.update(data => {
    let n = 0;
    for (const p of Object.values(data.properties)) {
      const c = matchCase(p);
      const found = matchSheriff(p, c && c.courtDocketNumber);
      if (found && syncSheriffListing(p, found)) n++;
    }
    return n;
  });
}

// ---- Sheriff sale outcomes (sales that left the open list) ----
// One store per county (Camden: sheriff-outcomes.json, Burlington:
// burlington-sheriff-outcomes.json), each read from that county's CivilView
// Sold\Cancelled list.
const OUTCOME_COUNTIES = Object.values(PIPELINE_COUNTIES).filter(c => c.civilViewId);

async function resolvedSheriffOutcomes(county = CAMDEN) {
  const store = await readJsonFileSafe(county.outcomesFile, null);
  if (!store) return [];
  const log = await county.logStore.read();
  return sheriffOutcomes.resolveOutcomes(store, await readCamdenCasesForLog(county), Object.values(log.properties || {}));
}

function runSheriffOutcomeScan(county = CAMDEN) {
  if (county.outcomeScan) return county.outcomeScan;
  county.outcomeScan = (async () => {
    const sheriff = await readJsonFileSafe(DATA_FILE, null);
    const log = await county.logStore.read();
    return sheriffOutcomes.scanSheriffOutcomes({
      file: county.outcomesFile,
      openListings: (sheriff && sheriff.properties) || [],
      cases: await readCamdenCasesForLog(county),
      logProperties: Object.values(log.properties || {}),
      countyId: county.civilViewId,
      countyName: county.label
    });
  })().finally(() => { county.outcomeScan = null; });
  return county.outcomeScan;
}

// After each sheriff scrape: check each county's Sold\Cancelled list, then refresh
// that county's log. Counties run one after the other, so CivilView only sees one
// session at a time. Each scan reads at most 40 detail pages. While a county has
// more queued (the first run after deploy, or a busy week) another batch for it
// follows every 20 minutes until its queue is empty or CivilView stops serving
// pages; then the nightly run takes over.
const OUTCOME_BATCH_GAP_MS = 20 * 60 * 1000;
let outcomeBatchTimer = null;
let outcomeChain = null;
function afterSheriffScrape(counties = OUTCOME_COUNTIES) {
  if (outcomeChain) return outcomeChain;
  clearTimeout(outcomeBatchTimer);
  outcomeBatchTimer = null;
  outcomeChain = (async () => {
    const more = [];
    for (const county of counties) {
      try {
        const summary = await runSheriffOutcomeScan(county);
        if (summary && summary.pending > 0 && summary.fetched > 0 && !summary.stoppedEarly) {
          console.log(`  📜 ${county.label}: ${summary.pending} sheriff outcome pages still queued; next batch in 20 min`);
          more.push(county);
        }
      } catch (e) {
        console.warn(`${county.label} sheriff outcome scan failed:`, e.message);
      }
      try { await syncCamdenLogSheriffSales(county); } catch (e) { console.warn(`${county.label} Log sheriff sync failed:`, e.message); }
    }
    if (more.length) {
      const next = () => {
        // Let the sheriff scrape have CivilView to itself.
        if (isScrapingInProgress) outcomeBatchTimer = setTimeout(next, OUTCOME_BATCH_GAP_MS);
        else afterSheriffScrape(more);
      };
      outcomeBatchTimer = setTimeout(next, OUTCOME_BATCH_GAP_MS);
    }
  })().finally(() => { outcomeChain = null; });
  return outcomeChain;
}

app.get(COUNTY_API + '/sheriff-outcomes', async (req, res) => {
  const county = countyOf(req);
  try {
    // Philadelphia: listings that left the Sheriff's sale lists, matched to cases by OPA number.
    if (county.isPhilly) {
      const { on, off } = await phillySheriffByParcel();
      const data = await readJsonFileSafe(county.dataFile, null);
      const byInstrument = {};
      for (const c of (data && data.cases) || []) {
        const parcel = c.opa && c.opa.parcel ? String(c.opa.parcel) : '';
        const r = parcel && !on.has(parcel) ? off.get(parcel) : null;
        if (!r) continue;
        const key = sheriffOutcomes.statusKind(r.status);
        const def = sheriffOutcomes.OUTCOMES[key] || sheriffOutcomes.OUTCOMES.OFF_LIST;
        const date = phillySheriff.usDate(String(r.offListSince || '').slice(0, 10));
        byInstrument[c.instrumentNumber] = {
          instrumentNumber: c.instrumentNumber, county: 'philadelphia',
          sheriffNumber: 'PHL-' + r.sheriffNumber, salesDate: r.salesDate, address: r.address, detailUrl: r.detailUrl,
          statusHistory: r.statusHistory || [],
          outcome: { key, label: def.label, tone: def.tone, advice: def.advice + ' Last listed as ' + r.status + ' for ' + r.salesDate + ' (' + r.saleType.toLowerCase() + ').', status: r.status, date }
        };
      }
      return res.json({ lastScan: null, lastSummary: null, scanning: false, records: Object.values(byInstrument), byInstrument });
    }
    if (!county.outcomesFile) return res.json({ lastScan: null, lastSummary: null, scanning: false, records: [], byInstrument: {} });
    const store = await readJsonFileSafe(county.outcomesFile, null);
    const records = await resolvedSheriffOutcomes(county);
    const byInstrument = {};
    for (const r of records) {
      if (!r.instrumentNumber) continue;
      const prev = byInstrument[r.instrumentNumber];
      // Several sheriff #s can point at one case (relisted); keep the latest sale.
      const t = s => { const m = String(s || '').match(/(\d+)\/(\d+)\/(\d{4})/); return m ? +m[3] * 1e4 + +m[1] * 100 + +m[2] : 0; };
      if (!prev || t(r.salesDate) >= t(prev.salesDate)) byInstrument[r.instrumentNumber] = r;
    }
    res.json({
      lastScan: (store && store.lastScan) || null,
      lastSummary: (store && store.lastSummary) || null,
      scanning: !!county.outcomeScan,
      records,
      byInstrument
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post(COUNTY_API + '/sheriff-outcomes/scan', (req, res) => {
  if (!isOwner(req.headers['x-auth-token'])) return res.status(403).json({ error: 'Owner password required' });
  const county = countyOf(req);
  if (!county.civilViewId) return res.json({ started: false, scanning: false });
  const already = !!outcomeChain;
  if (!already) afterSheriffScrape([county]);
  res.json({ started: !already, scanning: true });
});

// Fills a blank Lien from the linked Camden Pipeline case (Mortgage / Tax / Government).
// A Lien someone typed is never overwritten. Only writes when something changes.
// The linked Camden Pipeline case decides Lien (Mortgage / Tax / Government), so a
// wrong value typed in Excel gets corrected. Unlinked properties keep their own.
async function syncCamdenLogLienTypes(county = CAMDEN) {
  const match = await camdenCourtMatcher(county);
  const lienFor = p => {
    const c = match(p);
    const want = c ? LIEN_TYPE_FROM_PLAINTIFF[String(c.plaintiffType || '').toUpperCase()] || null : null;
    return want && String(p.lienType || '').trim() !== want ? want : null;
  };
  if (!Object.values((await county.logStore.read()).properties).some(lienFor)) return 0;
  return county.logStore.update(data => {
    let n = 0;
    for (const p of Object.values(data.properties)) {
      const lien = lienFor(p);
      if (!lien) continue;
      const was = String(p.lienType || '').trim();
      p.lienType = lien;
      addCamdenLogHistory(p, `${county.label} Pipeline`, was
        ? `Lien changed from ${was} to ${lien} (from the ${county.label} Pipeline case)`
        : `Lien set to ${lien} from the court case`);
      p.updatedAt = new Date().toISOString();
      n++;
    }
    return n;
  });
}

// PURSUE and PASS are decided in the Camden Log, not tagged on cards: the Pipeline
// shows them as locked pills read from the log. When the log moves a property to
// Pursue, Under Contract or Pass, its card's DOCS PULLED tag ("come back to this")
// is cleared, along with any old hand-typed PURSUE / PASS tag.
const LOG_DECISION_STAGES = ['pursue', 'uc', 'pass'];
const LOG_ONLY_TAGS = ['PURSUE', 'PASS'];
function cardTagsOf(ann) {
  return Array.isArray(ann.userTags) ? [...ann.userTags] : (ann.userTag ? [ann.userTag] : []);
}
// Removes tags from one card. Returns true when something changed.
function dropCardTags(annotations, inst, drop) {
  const ann = annotations[inst];
  if (!ann) return false;
  const tags = cardTagsOf(ann);
  const next = tags.filter(t => !drop.includes(t));
  if (next.length === tags.length && !ann.userTag) return false;
  delete ann.userTag;
  ann.userTags = next;
  return true;
}
async function syncCamdenCardForStage(property, prevStage, county = CAMDEN) {
  if (prevStage === property.stage || !LOG_DECISION_STAGES.includes(property.stage)) return;
  const c = (await camdenCourtMatcher(county))(property);
  if (!c || !c.instrumentNumber) return;
  const annotations = await readAnnotations(county);
  if (dropCardTags(annotations, String(c.instrumentNumber), ['DOCS PULLED', ...LOG_ONLY_TAGS])) await writeAnnotations(annotations, county);
}
// DOCS PULLED means "come back to this, not in the log yet", so it goes once the
// property is in the log.
// True when a Camden case is linked to a property in the log.
async function camdenLogPropertyLinked(inst, county = CAMDEN) {
  const data = await county.logStore.read();
  const match = await camdenCourtMatcher(county);
  return Object.values(data.properties).some(p => { const c = match(p); return c && String(c.instrumentNumber) === String(inst); });
}
async function clearDocsPulledForLogged(property, county = CAMDEN) {
  const c = (await camdenCourtMatcher(county))(property);
  if (!c || !c.instrumentNumber) return;
  const annotations = await readAnnotations(county);
  if (dropCardTags(annotations, String(c.instrumentNumber), ['DOCS PULLED', 'TRACK'])) await writeAnnotations(annotations, county);
}
// One time: cards linked to the log lose their old PURSUE / PASS tags (the log's
// pill replaces them) and DOCS PULLED (they're in the log now).
const cardCleanupRuns = {}; // county key -> promise
function cleanCamdenCardTagsOnce(county = CAMDEN) {
  // One run at a time: the Pipeline page asks for cards and the log index together.
  if (!cardCleanupRuns[county.key]) cardCleanupRuns[county.key] = runCamdenCardCleanup(county).catch(e => { delete cardCleanupRuns[county.key]; throw e; });
  return cardCleanupRuns[county.key];
}
async function runCamdenCardCleanup(county) {
  const first = await county.logStore.read();
  if (first.cardTagsCleanedV2) return;

  // 1) Cards tagged TRACK on the Pipeline but not in the log join the log in
  //    Continue to Track, logged and signed off by the owner (GC), so they stay
  //    on Camden Track once TRACK follows the log.
  const team = teamOf(county);
  const owner = team.signers.includes('GC') ? 'GC' : (team.signers[0] || team.users[0]);
  const cases = await readCamdenCasesForLog(county);
  const annotations0 = await readAnnotations(county);
  const match0 = buildCaseMatcher(cases);
  const report = await county.logStore.update(data => {
    const linked = new Set();
    const streets = new Set();
    for (const p of Object.values(data.properties)) {
      const c = match0(p);
      if (c) linked.add(String(c.instrumentNumber));
      streets.add(camdenStreetKey(p.address));
    }
    const out = { added: [], skippedNoAddress: 0, skippedDuplicate: 0 };
    const now = new Date().toISOString();
    for (const c of cases) {
      const inst = String(c.instrumentNumber || '');
      const tags = cardTagsOf(annotations0[inst] || {});
      if (!inst || !tags.includes('TRACK') || linked.has(inst)) continue;
      if (!c.propertyAddress) { out.skippedNoAddress++; continue; }
      const address = `${c.propertyAddress}, ${c.town || c.resolvedMunicipality || ''}, ${c.state || 'NJ'}${c.state === 'PA' && c.uspsZip ? ' ' + c.uspsZip : ''}`.replace(', , ', ', ');
      const key = camdenStreetKey(address);
      if (streets.has(key)) { out.skippedDuplicate++; continue; }
      const p = blankProperty({
        stage: 'track',
        address,
        docket: camdenDocketLabel(c.courtDocketNumber),
        caseLink: inst,
        lienType: LIEN_TYPE_FROM_PLAINTIFF[String(c.plaintiffType || '').toUpperCase()] || '',
        loggedBy: owner, loggedAt: now,
        signedOffBy: owner, signedOffAt: now
      });
      p.rank = nextBottomRank(data.properties);
      addCamdenLogHistory(p, owner, `Added to Continue to Track from ${county.label} Track (it was tagged TRACK on the Pipeline)`);
      data.properties[p.id] = p;
      linked.add(inst);
      streets.add(key);
      out.added.push(address);
    }
    return out;
  });
  console.log(`${county.label} Log: added ${report.added.length} TRACK cards to Continue to Track` +
    (report.skippedNoAddress ? `, skipped ${report.skippedNoAddress} with no address` : '') +
    (report.skippedDuplicate ? `, skipped ${report.skippedDuplicate} already in the log by address` : ''));

  // 2) Linked cards: the log decides PURSUE / PASS / TRACK, and DOCS PULLED goes.
  const data = await county.logStore.read();
  const match = await camdenCourtMatcher(county);
  const annotations = await readAnnotations(county);
  let changed = 0;
  for (const p of Object.values(data.properties)) {
    const c = match(p);
    if (!c || !c.instrumentNumber) continue;
    if (dropCardTags(annotations, String(c.instrumentNumber), ['DOCS PULLED', 'TRACK', ...LOG_ONLY_TAGS])) changed++;
  }
  if (changed) await writeAnnotations(annotations, county);
  await county.logStore.update(d => { d.cardTagsCleanedV2 = new Date().toISOString(); });
  console.log(`${county.label} Log: cleaned PURSUE / PASS / TRACK / DOCS PULLED tags on ${changed} linked cards`);
}

// ---- Contacts ----
// Anyone on the team adds and edits; reviewers delete. A contact with the same
// email, or the same name at the same company, is a duplicate.
function sameContact(a, b) {
  const lc = s => String(s || '').trim().toLowerCase();
  return (a.email && lc(a.email) === lc(b.email)) || (lc(a.name) === lc(b.name) && lc(a.org) === lc(b.org));
}
app.post(COUNTY_API + '/log/contacts', requireTracker, async (req, res) => {
  try {
    const { contact, error } = cleanContact(req.body || {});
    if (error) return res.status(400).json({ error });
    const now = new Date().toISOString();
    Object.assign(contact, { id: camdenLogId(), createdBy: req.tracker.user, createdAt: now, updatedBy: req.tracker.user, updatedAt: now });
    const dup = await countyOf(req).contactsStore.update(data => {
      const d = Object.values(data.contacts).find(x => sameContact(x, contact));
      if (d && !req.body.allowDuplicate) return d;
      data.contacts[contact.id] = contact;
      return null;
    });
    if (dup) return res.status(409).json({ error: `${dup.name} is already a contact`, contact: dup });
    res.json({ contact });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.patch(COUNTY_API + '/log/contacts/:id', requireTracker, async (req, res) => {
  try {
    const result = await countyOf(req).contactsStore.update(data => {
      const c = data.contacts[req.params.id];
      if (!c) return { status: 404, error: 'That contact was deleted' };
      const { contact, error } = cleanContact(req.body || {}, c);
      if (error) return { status: 400, error };
      Object.assign(contact, { updatedBy: req.tracker.user, updatedAt: new Date().toISOString() });
      data.contacts[c.id] = contact;
      return { contact };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json({ contact: result.contact });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
// Deleting a contact unlinks it from the properties of every Log sharing that contact list; reach-outs keep the name.
app.delete(COUNTY_API + '/log/contacts/:id', requireTracker, requireReviewer, async (req, res) => {
  try {
    const id = req.params.id;
    const store = countyOf(req).contactsStore;
    await store.update(data => { delete data.contacts[id]; });
    for (const c of Object.values(PIPELINE_COUNTIES)) {
      if (!c.logStore || c.contactsStore !== store) continue;
      const used = Object.values((await c.logStore.read()).properties).some(p => (p.contactIds || []).includes(id));
      if (used) await c.logStore.update(data => {
        for (const p of Object.values(data.properties)) if ((p.contactIds || []).includes(id)) p.contactIds = p.contactIds.filter(x => x !== id);
      });
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---- Estimated value (Sheriff Sale table) ----
// Nearby same-town sales from the state parcel records, adjusted to today with
// FHFA's Camden metro index (scrapers/value-estimate.js). Filled in the
// background for properties on the Sheriff Sale table and refreshed monthly;
// "Recalculate" in the panel runs it on demand.
const ESTIMATE_STAGES = ['sheriff'];
const ESTIMATE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const ESTIMATE_RETRY_MS = 7 * 24 * 60 * 60 * 1000;   // after a miss (no parcel / too few sales)
const HPI_CACHE_FILE = path.join(CONFIG.outputDir, 'fhfa-hpi-camden.json');
const SALES_CACHE_FILE = path.join(CONFIG.outputDir, 'nj-sr1a-sales.json');   // state sales files, refreshed monthly

async function computeEstimate(p, county) {
  const c = (await camdenCourtMatcher(county))(p);
  const fromSheriff = parseParcelText(p.sheriffAuto && p.sheriffAuto.parcel);
  const parcel = c && c.block && c.lot ? { block: String(c.block), lot: String(c.lot) } : fromSheriff;
  const est = await estimateValue({
    county: county.key, address: p.address, town: (c && (c.town || c.resolvedMunicipality)) || '',
    block: parcel && parcel.block, lot: parcel && parcel.lot, hpiCacheFile: HPI_CACHE_FILE, salesCacheFile: SALES_CACHE_FILE
  });
  return { ...est, forAddress: p.address, computedAt: new Date().toISOString() };
}
function estimateDue(p) {
  if (!ESTIMATE_STAGES.includes(p.stage)) return false;
  const e = p.valueEstimate;
  if (!e || e.forAddress !== p.address || (!e.error && e.method !== METHOD_VERSION)) return true;
  const age = Date.now() - Date.parse(e.computedAt || 0);
  return age > (e.error ? ESTIMATE_RETRY_MS : ESTIMATE_MAX_AGE_MS);
}
async function saveEstimate(county, id, est) {
  return county.logStore.update(data => {
    const p = data.properties[id];
    if (!p) return null;
    p.valueEstimate = est;
    return p;
  });
}
// One background pass per county at a time, one property after another.
function fillEstimates(county) {
  if (county.estimating) return county.estimating;
  county.estimating = (async () => {
    const due = Object.values((await county.logStore.read()).properties).filter(estimateDue);
    for (const p of due) {
      try { await saveEstimate(county, p.id, await computeEstimate(p, county)); }
      catch (e) { console.warn(`${county.label} value estimate failed for ${p.address}:`, e.message); }
    }
  })().finally(() => { county.estimating = null; });
  return county.estimating;
}

// ---- Estimated value for NJ Pipeline cards on the sheriff sale list ----
// The page sends the instrument numbers of its On Sheriff Sale cards; cached
// estimates come back at once and missing ones are worked out in the background
// (one county pass at a time), so the page asks again until none are pending.
function caseEstimatesFile(county) { return path.join(CONFIG.outputDir, county.key + '-case-estimates.json'); }
function caseAddress(c) { return c.propertyAddress ? [c.propertyAddress, c.town || c.resolvedMunicipality, 'NJ'].filter(Boolean).join(', ') : ''; }
function caseEstimateDue(e, c) {
  if (!e || e.forAddress !== caseAddress(c) || (!e.error && e.method !== METHOD_VERSION)) return true;
  return Date.now() - Date.parse(e.computedAt || 0) > (e.error ? ESTIMATE_RETRY_MS : ESTIMATE_MAX_AGE_MS);
}
function fillCaseEstimates(county, cases) {
  county.caseQueue = county.caseQueue || new Map();
  for (const c of cases) county.caseQueue.set(String(c.instrumentNumber), c);
  if (county.caseEstimating) return county.caseEstimating;
  county.caseEstimating = (async () => {
    while (county.caseQueue.size) {
      const [inst, c] = county.caseQueue.entries().next().value;
      county.caseQueue.delete(inst);
      let est;
      try {
        est = await estimateValue({ county: county.key, address: caseAddress(c), town: c.town || c.resolvedMunicipality || '',
          block: c.block, lot: c.lot, hpiCacheFile: HPI_CACHE_FILE, salesCacheFile: SALES_CACHE_FILE });
      } catch (e) { console.warn(`${county.label} card value estimate failed for ${inst}:`, e.message); continue; }
      const store = await readJsonFileSafe(caseEstimatesFile(county), { byCase: {} });
      store.byCase = store.byCase || {};
      store.byCase[inst] = { ...est, forAddress: caseAddress(c), computedAt: new Date().toISOString() };
      await fs.writeFile(caseEstimatesFile(county), JSON.stringify(store));
    }
  })().finally(() => { county.caseEstimating = null; });
  return county.caseEstimating;
}
app.post(COUNTY_API + '/case-estimates', async (req, res) => {
  const county = countyOf(req);
  try {
    const ids = new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).slice(0, 1000).map(String));
    const cases = (await readCamdenCasesForLog(county)).filter(c => ids.has(String(c.instrumentNumber)) && caseAddress(c));
    const store = await readJsonFileSafe(caseEstimatesFile(county), { byCase: {} });
    const estimates = {};
    const due = [];
    for (const c of cases) {
      const inst = String(c.instrumentNumber);
      const e = (store.byCase || {})[inst];
      if (e) estimates[inst] = { value: e.value || null, low: e.low || null, high: e.high || null, error: e.error || null, confidence: e.confidence || null, confidenceWhy: e.confidenceWhy || [], capped: e.capped || null,
        compCount: e.compCount || 0, town: e.subject && e.subject.town, indexedTo: e.indexedTo, computedAt: e.computedAt };
      if (caseEstimateDue(e, c)) due.push(c);
    }
    if (due.length) fillCaseEstimates(county, due).catch(() => {});
    res.json({ estimates, pending: due.length + (county.caseQueue ? county.caseQueue.size : 0), dataWarning: dataWarning() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post(COUNTY_API + '/log/properties/:id/estimate', requireTracker, async (req, res) => {
  const county = countyOf(req);
  try {
    const p = (await county.logStore.read()).properties[req.params.id];
    if (!p) return res.status(404).json({ error: 'That property is no longer in the log' });
    const saved = await saveEstimate(county, p.id, await computeEstimate(p, county));
    res.json({ property: withCourt(saved, await camdenCourtMatcher(county)) });
  } catch (e) {
    res.status(502).json({ error: 'Could not reach the state parcel records: ' + e.message });
  }
});

app.post(COUNTY_API + '/log/identify', (req, res) => {
  const who = trackerIdentity(req.body?.user, req.body?.pin, teamOf(countyOf(req)));
  if (who.error) return res.status(who.status).json({ error: who.error });
  res.json({ success: true, ...who });
});

app.get(COUNTY_API + '/log', async (req, res) => {
  const county = countyOf(req);
  try {
    try { await syncCamdenLogSheriffSales(county); } catch (e) { console.warn('Camden Log sheriff sync failed:', e.message); }
    try { await syncCamdenLogLienTypes(county); } catch (e) { console.warn('Camden Log lien sync failed:', e.message); }
    try { await cleanCamdenCardTagsOnce(county); } catch (e) { console.warn('Camden card tag cleanup failed:', e.message); }
    const data = await county.logStore.read();
    const match = await camdenCourtMatcher(county);
    if (Object.values(data.properties).some(estimateDue)) fillEstimates(county).catch(() => {});
    const team = teamOf(county);
    res.json({
      settings: data.settings,
      openTeam: team.open,
      users: team.users,
      reviewers: team.reviewers,
      signers: team.signers,
      signoffStages: SIGNOFF_STAGES,
      pinUsers: Object.keys(team.pins),
      columns: data.columns,
      reoColumns: data.reoColumns,
      sheriffColumns: data.sheriffColumns,
      reachMethods: REACH_METHODS,
      estimateDataWarning: dataWarning(),
      contacts: Object.values(await contactsById(county)),
      contactRoles: CONTACT_ROLES,
      stages: CAMDEN_LOG_STAGES.map(id => ({ id, name: CAMDEN_LOG_STAGE_NAMES[id] })),
      properties: Object.values(data.properties).map(p => withCourt(p, match))
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post(COUNTY_API + '/log/properties', requireTracker, async (req, res) => {
  const county = countyOf(req);
  try {
    const body = req.body || {};
    const now = new Date().toISOString();
    const p = blankProperty({ loggedBy: req.tracker.user, loggedAt: now });
    const { stage: _stage, pursue: _pursue, comment: _comment, allowDuplicate: _dup, ...fields } = body;
    const ctxData = await county.logStore.read();
    const err = applyPatch(p, fields, req.tracker.user, { users: req.team.users, columns: allLogColumns(ctxData), signers: req.team.signers, contacts: await contactsById(county) });
    if (err) return res.status(400).json({ error: err });
    if (!p.address) return res.status(400).json({ error: 'Address is required' });
    if (CAMDEN_LOG_STAGES.includes(body.stage)) {
      const gate = signOffGate(p, body.stage, req.tracker.user, { signers: req.team.signers });
      if (gate.error) return res.status(403).json({ error: gate.error });
      p.stage = body.stage;
      if (gate.autoSign) { p.signedOffBy = req.tracker.user; p.signedOffAt = now; }
    }
    if (['Yes', 'Maybe'].includes(body.pursue)) p.pursue = body.pursue;
    addCamdenLogHistory(p, req.tracker.user, `Logged into ${CAMDEN_LOG_STAGE_NAMES[p.stage]}`);
    const firstComment = String(body.comment || '').trim();
    if (firstComment) p.comments.push({ id: camdenLogId(), author: req.tracker.user, at: now, text: firstComment.slice(0, 5000), parentId: null });
    const duplicate = await county.logStore.update(data => {
      const key = camdenStreetKey(p.address);
      const dup = Object.values(data.properties).find(x => camdenStreetKey(x.address) === key);
      if (dup && !body.allowDuplicate) return dup;
      p.rank = nextBottomRank(data.properties); // new properties go to the bottom
      data.properties[p.id] = p;
      return null;
    });
    if (duplicate) {
      return res.status(409).json({ error: `${duplicate.address} is already in ${CAMDEN_LOG_STAGE_NAMES[duplicate.stage]}`, id: duplicate.id });
    }
    try { await syncCamdenCardForStage(p, null, county); await clearDocsPulledForLogged(p, county); } catch (e) { console.warn('Camden card tag sync failed:', e.message); }
    res.json({ property: withCourt(p, await camdenCourtMatcher(county)) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.patch(COUNTY_API + '/log/properties/:id', requireTracker, async (req, res) => {
  const county = countyOf(req);
  try {
    const contacts = await contactsById(county);
    const result = await county.logStore.update(data => {
      const p = data.properties[req.params.id];
      if (!p) return { status: 404, error: 'That property is no longer in the log' };
      const prevStage = p.stage;
      const err = applyPatch(p, req.body || {}, req.tracker.user, { users: req.team.users, columns: allLogColumns(data), signers: req.team.signers, reviewer: req.tracker.reviewer, contacts });
      if (err) return { status: 400, error: err };
      return { property: p, prevStage };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    // Any save (a stage move to Track included, or a docket edit that links the case)
    // clears the card's DOCS PULLED: it's in the log now.
    try { await syncCamdenCardForStage(result.property, result.prevStage, county); await clearDocsPulledForLogged(result.property, county); } catch (e) { console.warn('Camden card tag sync failed:', e.message); }
    // Moved into Sheriff Sale (or its address changed): start its value estimate now.
    if (estimateDue(result.property)) fillEstimates(county).catch(() => {});
    res.json({ property: withCourt(result.property, await camdenCourtMatcher(county)) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post(COUNTY_API + '/log/properties/:id/signoff', requireTracker, requireSigner, async (req, res) => {
  const county = countyOf(req);
  try {
    const undo = !!req.body?.undo;
    const result = await county.logStore.update(data => {
      const p = data.properties[req.params.id];
      if (!p) return { status: 404, error: 'That property is no longer in the log' };
      if (undo) {
        addCamdenLogHistory(p, req.tracker.user, `Removed ${p.signedOffBy || ''} sign-off`.replace('  ', ' '));
        p.signedOffBy = null; p.signedOffAt = null;
        // Unsigned properties can't sit in Pursue / Track / Pass / Under Contract.
        if (SIGNOFF_STAGES.includes(p.stage)) {
          const from = CAMDEN_LOG_STAGE_NAMES[p.stage];
          p.stage = 'review';
          addCamdenLogHistory(p, req.tracker.user, `Moved from ${from} back to To Review (no longer signed off)`);
        }
      } else {
        p.signedOffBy = req.tracker.user; p.signedOffAt = new Date().toISOString();
        addCamdenLogHistory(p, req.tracker.user, 'Signed off');
      }
      p.updatedAt = new Date().toISOString();
      return { property: p };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json({ property: withCourt(result.property, await camdenCourtMatcher(county)) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post(COUNTY_API + '/log/properties/:id/comments', requireTracker, async (req, res) => {
  const county = countyOf(req);
  try {
    const textBody = String(req.body?.text || '').trim().slice(0, 5000);
    if (!textBody) return res.status(400).json({ error: 'Write something first' });
    const parentId = req.body?.parentId ? String(req.body.parentId) : null;
    const result = await county.logStore.update(data => {
      const p = data.properties[req.params.id];
      if (!p) return { status: 404, error: 'That property is no longer in the log' };
      p.comments = p.comments || [];
      if (parentId) {
        const parent = p.comments.find(c => c.id === parentId);
        if (!parent) return { status: 404, error: 'That comment was deleted' };
        // One level of replies: a reply to a reply joins the same thread.
        p.comments.push({ id: camdenLogId(), author: req.tracker.user, at: new Date().toISOString(), text: textBody, parentId: parent.parentId || parent.id });
      } else {
        p.comments.push({ id: camdenLogId(), author: req.tracker.user, at: new Date().toISOString(), text: textBody, parentId: null });
      }
      p.updatedAt = new Date().toISOString();
      return { property: p };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json({ property: withCourt(result.property, await camdenCourtMatcher(county)) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// People delete their own comments; reviewers can delete any. Deleting a comment
// removes its replies too.
app.delete(COUNTY_API + '/log/properties/:id/comments/:commentId', requireTracker, async (req, res) => {
  const county = countyOf(req);
  try {
    const result = await county.logStore.update(data => {
      const p = data.properties[req.params.id];
      if (!p) return { status: 404, error: 'That property is no longer in the log' };
      const c = (p.comments || []).find(x => x.id === req.params.commentId);
      if (!c) return { property: p };
      if (c.author !== req.tracker.user && !req.tracker.reviewer) return { status: 403, error: 'You can only delete your own comments' };
      p.comments = p.comments.filter(x => x.id !== c.id && x.parentId !== c.id);
      p.updatedAt = new Date().toISOString();
      return { property: p };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json({ property: withCourt(result.property, await camdenCourtMatcher(county)) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete(COUNTY_API + '/log/properties/:id', requireTracker, requireReviewer, async (req, res) => {
  const county = countyOf(req);
  try {
    await county.logStore.update(data => { delete data.properties[req.params.id]; });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put(COUNTY_API + '/log/settings', requireTracker, requireReviewer, async (req, res) => {
  const county = countyOf(req);
  try {
    const sellingPct = cleanPct(req.body?.sellingPct);
    const renoDefault = cleanNumber(req.body?.renoDefault);
    if (sellingPct === undefined || sellingPct === null) return res.status(400).json({ error: 'Selling costs must be a percent between 0 and 50' });
    if (renoDefault === undefined || renoDefault === null || renoDefault < 0) return res.status(400).json({ error: 'Reno budget must be a dollar amount' });
    const settings = await county.logStore.update(data => {
      data.settings = { sellingPct, renoDefault, updatedBy: req.tracker.user, updatedAt: new Date().toISOString() };
      return data.settings;
    });
    res.json({ settings });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Saves a dragged row order: ids top to bottom for the table being viewed.
app.post(COUNTY_API + '/log/order', requireTracker, async (req, res) => {
  const county = countyOf(req);
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).slice(0, 5000) : null;
    if (!ids || !ids.length) return res.status(400).json({ error: 'No order sent' });
    await county.logStore.update(data => {
      ids.forEach((id, i) => { if (data.properties[id]) data.properties[id].rank = i; });
    });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Reviewer-only: save the shared column layout (order, names, hidden, team columns).
app.put(COUNTY_API + '/log/columns', requireTracker, requireReviewer, async (req, res) => {
  const county = countyOf(req);
  try {
    if (!Array.isArray(req.body?.columns)) return res.status(400).json({ error: 'No columns sent' });
    // set: 'reo' or 'sheriff' saves that table's own layout; otherwise the shared one.
    const set = STAGE_LAYOUTS[req.body.set] ? req.body.set : null;
    const key = set ? STAGE_LAYOUTS[set].key : 'columns';
    const columns = await county.logStore.update(data => {
      data[key] = normalizeColumns(req.body.columns, set || undefined);
      return data[key];
    });
    res.json({ columns, set: set || 'shared' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Which Camden pipeline cases are already in the log: { instrumentNumber: { id, stage } }.
// The Camden Pipeline cards use it to show "In Log" instead of "+ Log".
// { instrumentNumber: { id, stage, visited } } for every case linked to the log.
async function camdenLogCaseIndex(county = CAMDEN) {
  const data = await county.logStore.read();
  const match = await camdenCourtMatcher(county);
  const index = {};
  for (const p of Object.values(data.properties)) {
    const c = match(p);
    if (c && !index[c.instrumentNumber]) index[c.instrumentNumber] = { id: p.id, stage: p.stage, visited: (p.visits || []).length > 0 };
  }
  return index;
}

app.get(COUNTY_API + '/log/case-index', async (req, res) => {
  const county = countyOf(req);
  try {
    try { await cleanCamdenCardTagsOnce(county); } catch (e) { console.warn('Camden card tag cleanup failed:', e.message); }
    res.json({ index: await camdenLogCaseIndex(county) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const LIEN_TYPE_FROM_PLAINTIFF = { MORTGAGE: 'Mortgage', TAX_LIEN: 'Tax', GOVERNMENT: 'Government' };
// "SWCF000743-26" -> "F-000743-26"
function camdenDocketLabel(docket) {
  const d = String(docket || '').trim().replace(/^SWC/i, '');
  return d.replace(/^F-?/i, 'F-');
}

// "+ Log" on a Camden Pipeline card: adds the case's property to the Log table with
// the address, docket, case link and lien type filled in, or returns the entry that
// is already there.
app.post(COUNTY_API + '/log/from-case', requireTracker, async (req, res) => {
  const county = countyOf(req);
  try {
    const inst = String(req.body?.instrumentNumber || '').trim();
    const pipelineCases = await readCamdenCasesForLog(county);
    const c = pipelineCases.find(x => String(x.instrumentNumber) === inst);
    if (!c) return res.status(404).json({ error: `That case is not in the ${county.label} pipeline` });
    const address = String(req.body?.address || '').trim()
      || (c.propertyAddress ? `${c.propertyAddress}, ${c.town || c.resolvedMunicipality || ''}, ${c.state || 'NJ'}${c.state === 'PA' && c.uspsZip ? ' ' + c.uspsZip : ''}`.replace(', , ', ', ') : '');
    if (!address) return res.status(400).json({ error: 'This case has no property address yet' });

    const match = buildCaseMatcher(pipelineCases);
    const now = new Date().toISOString();
    // "PASS" typed on a card: pass it in the log (same sign-off rule as the log).
    const passing = req.body?.stage === 'pass';
    const passReason = String(req.body?.passReason || '').trim();
    const ctx = { users: req.team.users, columns: null, signers: req.team.signers };
    const result = await county.logStore.update(data => {
      ctx.columns = data.columns;
      const key = camdenStreetKey(address);
      const existing = Object.values(data.properties).find(p => {
        const m = match(p);
        return (m && String(m.instrumentNumber) === inst) || camdenStreetKey(p.address) === key;
      });
      if (existing) {
        if (!passing || existing.stage === 'pass') return { property: existing, existing: true };
        const prevStage = existing.stage;
        const err = applyPatch(existing, { stage: 'pass', passReason }, req.tracker.user, ctx);
        if (err) return { error: err };
        addCamdenLogHistory(existing, req.tracker.user, `Passed from the ${county.label} Pipeline card`);
        return { property: existing, existing: true, prevStage };
      }
      if (passing) {
        // Check the sign-off rule before creating anything.
        const gate = signOffGate({ signedOffAt: null }, 'pass', req.tracker.user, { signers: req.team.signers });
        if (gate.error) return { error: gate.error };
      }
      const p = blankProperty({
        address,
        docket: camdenDocketLabel(c.courtDocketNumber),
        caseLink: inst,
        lienType: LIEN_TYPE_FROM_PLAINTIFF[String(c.plaintiffType || '').toUpperCase()] || '',
        // Philadelphia dockets carry the amount claimed (or the judgment).
        debt: (c.phl && (c.phl.judgmentAmount || c.phl.complaintAmount)) || null,
        plaintiff: (c.phl && c.primaryPlaintiff) || '',
        loggedBy: req.tracker.user,
        loggedAt: now
      });
      addCamdenLogHistory(p, req.tracker.user, `Logged from the ${county.label} Pipeline card`);
      p.rank = nextBottomRank(data.properties); // new properties go to the bottom
      if (passing) {
        const err = applyPatch(p, { stage: 'pass', passReason }, req.tracker.user, ctx);
        if (err) return { error: err };
      }
      data.properties[p.id] = p;
      return { property: p, existing: false, prevStage: 'log' };
    });
    if (result.error) return res.status(403).json({ error: result.error });
    if (!result.existing || result.prevStage) {
      try {
        await clearDocsPulledForLogged(result.property, county);
        await syncCamdenCardForStage(result.property, result.prevStage || null, county);
      } catch (e) { console.warn('Camden card tag sync failed:', e.message); }
    }
    res.json({ ...result, property: withCourt(result.property, match) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Reviewer-only: read the old Excel workbook (sent as base64) into the log.
// Addresses already in the log are skipped, so running it twice adds nothing.
app.post(COUNTY_API + '/log/import', requireTracker, requireReviewer, async (req, res) => {
  const county = countyOf(req);
  try {
    const b64 = String(req.body?.fileBase64 || '');
    if (!b64) return res.status(400).json({ error: 'No file received' });
    const buffer = Buffer.from(b64, 'base64');
    const summary = await county.logStore.update(async data => {
      const { added, skipped } = await importCamdenWorkbook(buffer, { existing: Object.values(data.properties) });
      for (const p of added) data.properties[p.id] = p;
      const byStage = {};
      for (const p of added) byStage[p.stage] = (byStage[p.stage] || 0) + 1;
      return { added: added.length, byStage, skipped };
    });
    res.json(summary);
  } catch (e) {
    res.status(400).json({ error: `Could not read that workbook: ${e.message}` });
  }
});

// Enrich Camden data (resolve addresses)

app.post(COUNTY_API + '/enrich', checkAuth, async (req, res) => {
  const county = countyOf(req);
  if (county.enrich.running) {
    return res.status(429).json({ error: 'Enrichment already in progress', status: county.enrich.last });
  }

  try {
    await fs.access(county.dataFile);
  } catch (e) {
    return res.status(400).json({ error: `No ${county.label} data found. Upload a CSV first.`, needsCsv: true });
  }

  const testMode = req.body.testMode === true;
  // Audit addresses stored by earlier runs instead of skipping them.
  const reverify = req.body.reverify === true;
  county.enrich.running = true;
  county.enrich.last = { started: new Date().toISOString(), status: 'running', testMode };
  res.json({ message: testMode ? 'Test enrichment started (10 cases)' : 'Enrichment started', status: county.enrich.last });

  try {
    const content = await fs.readFile(county.dataFile, 'utf8');
    let data = JSON.parse(content);

    if (county.isPhilly) {
      // Philadelphia: property facts from the city's OPA data, not the NJ parcel layer.
      const result = await philly.enrichWithOpa(data.cases || [], { force: reverify });
      data.enrichmentSummary = phillyEnrichmentSummary(data.cases || []);
      await writeJsonAtomic(county.dataFile, data);
      county.enrich.last = { completed: new Date().toISOString(), status: 'completed', totalCases: (data.cases || []).length, withAddress: (data.cases || []).filter(c => c.propertyAddress).length, enrichmentSummary: data.enrichmentSummary, checked: result.checked, testMode };
      return;
    }

    data = await enrichCamdenCases(data, { testMode, testLimit: 10, reverify });

    await fs.writeFile(county.dataFile, JSON.stringify(data, null, 2));

    // Persist resolved parcels to the cache so they survive future CSV uploads.
    await updateEnrichCache(data.cases, county);

    const withAddress = data.cases.filter(c => c.propertyAddress).length;
    county.enrich.last = {
      completed: new Date().toISOString(),
      status: 'completed',
      totalCases: data.totalCases,
      withAddress,
      enrichmentSummary: data.enrichmentSummary,
      testMode
    };
  } catch (error) {
    county.enrich.last = { completed: new Date().toISOString(), status: 'error', error: error.message };
    console.error(`${county.label} enrichment error:`, error);
  } finally {
    county.enrich.running = false;
  }
});

// ============== PHILADELPHIA DOCKETS (from the Tampermonkey script) ==============
async function writeJsonAtomic(file, data) {
  await ensureDataDir();
  const tmp = file + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(data, null, 2));
  await fs.rename(tmp, file);
}

function phillyEnrichmentSummary(cases) {
  const withAddress = cases.filter(c => c.propertyAddress).length;
  const withOpa = cases.filter(c => c.opa).length;
  return {
    addressesFound: withAddress,
    propertyRecordsFound: withOpa,
    hitRate: cases.length ? Math.round(withAddress / cases.length * 100) + '%' : '0%'
  };
}

// Docket posts arrive one every few seconds; this keeps their read-modify-write in order.
let phillyWriteChain = Promise.resolve();
function phillyExclusive(fn) {
  const run = phillyWriteChain.then(fn, fn);
  phillyWriteChain = run.catch(() => {});
  return run;
}

// The city-recordings step (no captcha) a little after cards change, so the
// plaintiff check and mortgage lists don't wait for the Records script.
let phillyCityTimer = null;
function phillyCitySoon(ms = 30000) {
  clearTimeout(phillyCityTimer);
  phillyCityTimer = setTimeout(() => phillyMortgageCityStep().catch(e => console.warn('Philadelphia city recordings failed:', e.message)), ms);
}
async function retryPhillyAddresses() {
  const county = PIPELINE_COUNTIES.philadelphia;
  return phillyExclusive(async () => {
    const data = await readJsonFileSafe(county.dataFile, null);
    if (!data || !Array.isArray(data.cases)) return;
    const result = await philly.enrichWithOpa(data.cases);
    if (!result.tried && !result.checked) return;
    data.enrichmentSummary = phillyEnrichmentSummary(data.cases);
    await writeJsonAtomic(county.dataFile, data);
    console.log(`🏠 Philadelphia addresses: ${result.loose} of ${result.tried} unmatched cards matched by the fallback`);
  }).finally(() => phillyCitySoon(5000));
}

// Accepts docket summaries from the Philadelphia Docket Lookup script:
// { cases: [summary, ...] } (summary = the script's summarize() output, with history).
// The site password comes as ?token=, like the NJ court-status script.
app.options('/api/philadelphia/dockets', cors());
app.post('/api/philadelphia/dockets', cors(), async (req, res) => {
  const county = PIPELINE_COUNTIES.philadelphia;
  const list = Array.isArray(req.body && req.body.cases) ? req.body.cases : (req.body && req.body.caseId ? [req.body] : []);
  const valid = list.filter(s => s && /^\d{9}$/.test(String(s.caseId || '')) && !s.error);
  if (!valid.length) return res.status(400).json({ error: 'No docket summaries in the request' });
  try {
    const result = await phillyExclusive(async () => {
      const data = (await readJsonFileSafe(county.dataFile, null)) || { cases: [] };
      data.cases = data.cases || [];
      const byId = new Map(data.cases.map(c => [c.instrumentNumber, c]));
      const touched = [];
      let added = 0, updated = 0;
      for (const summary of valid) {
        const prev = byId.get(String(summary.caseId)) || null;
        const next = philly.buildCase(summary, prev);
        if (prev) { Object.keys(prev).forEach(k => delete prev[k]); Object.assign(prev, next); updated++; touched.push(prev); }
        else { data.cases.push(next); byId.set(next.instrumentNumber, next); added++; touched.push(next); }
      }
      let opaError = null;
      try { await philly.enrichWithOpa(touched); } catch (e) { opaError = e.message; console.warn('Philadelphia property lookup failed:', e.message); }
      phillyCitySoon();
      const now = new Date().toISOString();
      data.processedAt = data.processedAt || now;
      data.courtLastCheckedAt = now;
      data.totalCases = data.cases.length;
      data.summary = {
        open: data.cases.filter(c => c.courtStatus === 'OPEN').length,
        closed: data.cases.filter(c => c.courtStatus === 'CLOSED').length,
        stayed: data.cases.filter(c => c.courtStatus === 'STAY').length
      };
      data.enrichmentSummary = phillyEnrichmentSummary(data.cases);
      await writeJsonAtomic(county.dataFile, data);
      return { added, updated, total: data.cases.length, opaError, matched: touched.filter(c => c.opa).length };
    });
    res.json(Object.assign({ success: true }, result));
  } catch (e) {
    console.error('Philadelphia docket upsert failed:', e);
    res.status(500).json({ error: e.message });
  }
});

app.get(COUNTY_API + '/enrich/status', checkAuth, (req, res) => {
  const county = countyOf(req);
  res.json({ inProgress: county.enrich.running, lastStatus: county.enrich.last });
});

// ============== NJ COURTS STATUS (BROWSER-BASED) ==============
// Instead of Puppeteer (blocked by CAPTCHA), court status is checked via a
// bookmarklet that runs in the user's browser on the NJ Courts search page.
// The bookmarklet fetches cases from this server, searches NJ Courts, and
// POSTs results back one at a time.

// ============================================================
// ADD THIS TO server.js - right before the existing
// app.get(COUNTY_API + '/court-status-script' ...) endpoint
// ============================================================

// Refresh-mode batch loader for OPEN cases with docket numbers.
app.get(COUNTY_API + '/court-status-cases', async (req, res, next) => {
  const county = countyOf(req);
  const mode = (req.query.mode || 'default').toString().toLowerCase();
  if (mode !== 'refresh') return next();

  res.setHeader('Access-Control-Allow-Origin', '*');

  const token = req.query.token || req.headers['x-auth-token'];
  if (token !== SITE_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const content = await fs.readFile(county.dataFile, 'utf8');
    const data = JSON.parse(content);
    const testMode = req.query.test === 'true';
    const resume = req.query.resume === 'true';

    let batch;
    if (resume) {
      batch = await loadCourtRefreshBatch(county);
      if (!batch || batch.status !== 'running') {
        return res.json({
          mode,
          resume,
          batch: null,
          cases: [],
          message: 'No active refresh batch to resume.'
        });
      }
      if (!!batch.testMode !== testMode) {
        return res.status(409).json({
          error: `Active refresh batch mode mismatch. Existing batch is ${batch.testMode ? 'test' : 'full'} mode.`
        });
      }
    } else {
      batch = buildCourtRefreshBatch(getCamdenOpenRefreshCases(data, { testMode }), { testMode });
      await saveCourtRefreshBatch(batch, county);
    }

    const cases = getRemainingBatchCases(batch);
    console.log(`Serving ${cases.length} ${county.label} refresh cases (${resume ? 'resume' : 'new batch'}${testMode ? ', test mode' : ''})`);
    res.json({
      mode,
      resume,
      batch: summarizeCourtRefreshBatch(batch),
      cases
    });
  } catch (error) {
    if (error.code === 'ENOENT') {
      res.json({ mode, resume: req.query.resume === 'true', batch: null, cases: [] });
    } else {
      res.status(500).json({ error: error.message });
    }
  }
});

app.get(COUNTY_API + '/court-status-refresh/state', async (req, res) => {
  const county = countyOf(req);
  res.setHeader('Access-Control-Allow-Origin', '*');

  const token = req.query.token || req.headers['x-auth-token'];
  if (token !== SITE_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const batch = await loadCourtRefreshBatch(county);
    res.json({ batch: summarizeCourtRefreshBatch(batch) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get(COUNTY_API + '/court-search-config', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');

  const token = req.query.token || req.headers['x-auth-token'];
  if (token !== SITE_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  res.json({
    containsWholeWords
  });
});

// Serve cases that need court status lookup
app.get(COUNTY_API + '/court-status-cases', async (req, res) => {
  const county = countyOf(req);
  // Allow CORS for bookmarklet running on NJ Courts domain
  res.setHeader('Access-Control-Allow-Origin', '*');
  
  const token = req.query.token || req.headers['x-auth-token'];
  if (token !== SITE_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const content = await fs.readFile(county.dataFile, 'utf8');
    const data = JSON.parse(content);
    const testMode = req.query.test === 'true';
    const blankOnly = req.query.blankOnly === 'true';
    // Retry Errors (Tampermonkey): only cards a previous run saved as ERROR.
    const errorsOnly = req.query.errorsOnly === 'true';
    // Tracked Cases (Tampermonkey): only cards tagged TRACK, whatever their status --
    // a tracked case can be reinstated after closing, and there are only a handful.
    const trackedOnly = req.query.tracked === 'true';
    let trackedSet = null;
    if (trackedOnly) {
      const annotations = await readAnnotations(county);
      trackedSet = new Set(Object.entries(annotations)
        .filter(([, a]) => Array.isArray(a && a.userTags) && a.userTags.includes('TRACK'))
        .map(([instrumentNumber]) => instrumentNumber));
      // Cards linked to the county Log lose their TRACK tag: there, TRACK follows the
      // Log's table, so a case is tracked when its Log entry is in Continue to Track.
      if (county.hasLog) {
        try {
          const logIndex = await camdenLogCaseIndex(county);
          for (const [inst, entry] of Object.entries(logIndex)) {
            if (entry && entry.stage === 'track') trackedSet.add(inst);
          }
        } catch (e) {
          console.warn(`${county.label} Log index failed for tracked cases:`, e.message);
        }
      }
    }

    // Filter to cases that need court status
    let cases = (data.cases || []).filter(c => {
      const existingStatusRaw = (c.courtStatus || '').trim();
      const existingStatus = existingStatusRaw.toUpperCase();
      if (trackedOnly) {
        if (!trackedSet.has(c.instrumentNumber)) return false;
      } else if (errorsOnly) {
        if (existingStatus !== 'ERROR') return false;
      } else if (blankOnly) {
        if (existingStatusRaw) return false;
      } else {
        // Skip if already closed; OPEN cases can be re-scanned for richer docket/action data.
        if (existingStatus === 'CLOSED') return false;
      }
      const searchNames = Array.isArray(c.defendants) && c.defendants.length ? c.defendants : c.allDefendants;
      if (!Array.isArray(searchNames) || !searchNames.some(name => (name || '').trim())) return false;
      return true;
    });

    // Map to just the fields the bookmarklet needs
    cases = cases.map(mapCaseForCourtStatus);

    if (testMode) {
      cases = cases.slice(0, 10);
    }

    console.log(`📋 Serving ${cases.length} ${county.label} cases for court status lookup${trackedOnly ? ' (tracked only)' : errorsOnly ? ' (errors only)' : blankOnly ? ' (blank court status only)' : ''}${testMode ? ' (TEST MODE)' : ''}`);
    res.json(cases);
  } catch (error) {
    if (error.code === 'ENOENT') {
      res.json([]);
    } else {
      res.status(500).json({ error: error.message });
    }
  }
});

// Serve the bookmarklet script with config injected
app.get(COUNTY_API + '/court-status-script', (req, res) => {
  const token = req.query.token || '';
  const testMode = req.query.test === 'true';
  const runMode = (req.query.mode || 'default').toString().toLowerCase();
  const resumeMode = req.query.resume === 'true';
  const serverUrl = `https://${req.get('host')}`;

  const fs2 = require('fs');
  let coreScript;
  let script;
  try {
    coreScript = fs2.readFileSync(path.join(__dirname, 'scrapers', 'court-status-core.js'), 'utf8');
    script = fs2.readFileSync(path.join(__dirname, 'scrapers', 'court-status-bookmarklet.js'), 'utf8');
  } catch (e) {
    return res.status(500).send('// Error: court-status script files not found');
  }

  script = script.replace(/__SERVER_URL__/g, serverUrl);
  script = script.replace(/__AUTH_TOKEN__/g, token);
  script = script.replace(/__TEST_MODE__/g, testMode.toString());
  script = script.replace(/__RUN_MODE__/g, JSON.stringify(runMode));
  script = script.replace(/__RESUME_MODE__/g, resumeMode ? 'true' : 'false');
  // The bookmarklet is written against /api/camden; point it at this county,
  // and have the core prefer court rows from this county's venue.
  const county = countyOf(req);
  script = script.replace(/\/api\/camden\//g, `/api/${county.key}/`);
  script = `globalThis.__CSC_SEARCH_SKIP_WHOLE_WORDS__ = ${JSON.stringify(containsWholeWords)};\nglobalThis.__CSC_VENUE__ = ${JSON.stringify(county.label.toUpperCase())};\n\n${coreScript}\n\n${script}`;

  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.send(script);
});

// Receive individual case court status updates from the bookmarklet
app.options(COUNTY_API + '/court-status-update', cors());
app.post(COUNTY_API + '/court-status-update', cors({
  origin: '*',
  allowedHeaders: ['Content-Type', 'X-Auth-Token']
}), (req, res, next) => {
  const token = req.headers['x-auth-token'] || req.query.token;
  if (token === SITE_PASSWORD) next();
  else res.status(401).json({ error: 'Unauthorized' });
}, async (req, res) => {
  const county = countyOf(req);
  try {
    const { instrumentNumber, courtData } = req.body;
    if (!instrumentNumber || !courtData) {
      return res.status(400).json({ error: 'instrumentNumber and courtData required' });
    }

    const content = await fs.readFile(county.dataFile, 'utf8');
    const data = JSON.parse(content);

    const caseIdx = data.cases.findIndex(c => c.instrumentNumber === instrumentNumber);
    if (caseIdx === -1) {
      return res.status(404).json({ error: `Case ${instrumentNumber} not found` });
    }

    const existingStatus = (data.cases[caseIdx].courtStatus || '').toUpperCase();
    const incomingStatus = (courtData.courtStatus || '').toUpperCase();

    // Preserve manual/final overrides: don't downgrade OPEN/CLOSED/STAY to uncertain statuses.
    const isFinalStatus = existingStatus === 'OPEN' || existingStatus === 'CLOSED' || existingStatus === 'STAY' || existingStatus === 'REINSTATED';
    const isDowngrade = incomingStatus === 'RECHECK' || incomingStatus === 'NOT_FOUND' || incomingStatus === 'UNKNOWN';
    const mergedCourtData = { ...courtData };

    if (incomingStatus === 'RECHECK') {
      mergedCourtData.courtDocketNumber = data.cases[caseIdx].courtDocketNumber || '';
    }

    if (isFinalStatus && isDowngrade) {
      mergedCourtData.courtStatus = existingStatus;
      if (!mergedCourtData.courtDocketNumber) {
        mergedCourtData.courtDocketNumber = data.cases[caseIdx].courtDocketNumber || '';
      }
      console.log(`⚖️ ${instrumentNumber} → kept ${existingStatus}, merged non-status updates`);
    }

    // Flag whether the docket gained/changed entries since the previous scan.
    // Only judged when this scan actually returned actions; first-ever scan is not a "change".
    const actionSig = (o) => {
      const count = o.courtCaseActionCount || (Array.isArray(o.courtCaseActions) ? o.courtCaseActions.length : 0);
      return `${count}|${o.courtLatestActionDate || ''}|${o.courtLatestActionText || ''}`;
    };
    const incomingHasActions = (Array.isArray(mergedCourtData.courtCaseActions) && mergedCourtData.courtCaseActions.length > 0)
      || !!mergedCourtData.courtLatestActionText;
    if (incomingHasActions) {
      const prev = data.cases[caseIdx];
      const prevHadActions = (Array.isArray(prev.courtCaseActions) && prev.courtCaseActions.length > 0) || !!prev.courtLatestActionText;
      mergedCourtData.courtActionChanged = prevHadActions && actionSig(prev) !== actionSig(mergedCourtData);
    }

    Object.assign(data.cases[caseIdx], mergedCourtData);
    // When the Tampermonkey last saved a result, for this case and for the county.
    // The NJ Pipeline shows the county's, since each county is checked on its own schedule.
    const checkedAt = new Date().toISOString();
    data.cases[caseIdx].courtCheckedAt = checkedAt;
    data.courtLastCheckedAt = checkedAt;
    const annForCourt = await readAnnotations(county);
    pushScoreHistory(data.cases[caseIdx], annForCourt);
    data.cases[caseIdx] = scoreCamdenCase(data.cases[caseIdx]);
    await fs.writeFile(county.dataFile, JSON.stringify(data, null, 2));
    await writeAnnotations(annForCourt, county);

    console.log(`⚖️ ${instrumentNumber} → ${data.cases[caseIdx].courtStatus} (${mergedCourtData.courtDisposition || 'N/A'})`);
    res.json({ success: true, instrumentNumber, status: data.cases[caseIdx].courtStatus });
  } catch (error) {
    console.error('Court status update error:', error);
    res.status(500).json({ error: error.message });
  }
});

// One-shot admin: bulk-close all late-stage tax lien cases.
// Uses the exact same detection as the UI's isLateTaxLien() + getCaseStageContext().
app.post(COUNTY_API + '/admin/close-late-stage-tax-liens', async (req, res) => {
  const county = countyOf(req);
  const token = req.headers['x-auth-token'] || req.query.token;
  if (token !== SITE_PASSWORD) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const content = await fs.readFile(county.dataFile, 'utf8');
    const data = JSON.parse(content);
    const ann = await readAnnotations(county);

    let closed = 0;
    let skipped = 0;
    data.cases = data.cases.map(c => {
      if ((c.courtStatus || '').toUpperCase() === 'CLOSED') { skipped++; return c; }
      if (hasActiveOpenCourtState(c)) { skipped++; return c; }
      if (!isLateStageTaxLien(c)) { skipped++; return c; }

      c.courtStatus = 'CLOSED';
      c.courtStatusNote = 'BULK_CLOSED:LATE_STAGE_TAX_LIEN';
      pushScoreHistory(c, ann);
      c = scoreCamdenCase(c);
      closed++;
      return c;
    });

    await fs.writeFile(county.dataFile, JSON.stringify(data, null, 2));
    await writeAnnotations(ann, county);

    console.log(`Bulk-closed ${closed} late-stage tax lien cases (${skipped} skipped)`);
    res.json({ success: true, closed, skipped });
  } catch (error) {
    console.error('Bulk close error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Export Camden CSV — preserves original format, adds court status columns
app.options(COUNTY_API + '/admin/reopen-court-status-by-docket', cors());
app.post(COUNTY_API + '/admin/reopen-court-status-by-docket', cors({
  origin: '*',
  allowedHeaders: ['Content-Type', 'X-Auth-Token']
}), (req, res, next) => {
  const token = req.headers['x-auth-token'] || req.query.token;
  if (token === SITE_PASSWORD) next();
  else res.status(401).json({ error: 'Unauthorized' });
}, async (req, res) => {
  const county = countyOf(req);
  try {
    const rawDockets = Array.isArray(req.body?.dockets) ? req.body.dockets : [];
    const normalizedDockets = Array.from(new Set(rawDockets.map(normalizeCourtDocket).filter(Boolean)));
    if (!normalizedDockets.length) {
      return res.status(400).json({ error: 'dockets array required' });
    }

    const nextStatus = String(req.body?.courtStatus || 'OPEN').toUpperCase();
    if (!['OPEN', 'RECHECK'].includes(nextStatus)) {
      return res.status(400).json({ error: 'courtStatus must be OPEN or RECHECK' });
    }

    const notePrefix = String(req.body?.note || 'ADMIN_REOPENED:DOCKET_BATCH').trim() || 'ADMIN_REOPENED:DOCKET_BATCH';
    const content = await fs.readFile(county.dataFile, 'utf8');
    const data = JSON.parse(content);
    const ann = await readAnnotations(county);
    const notFound = new Set(normalizedDockets);
    const updated = [];

    data.cases = data.cases.map(c => {
      const normalizedCaseDocket = normalizeCourtDocket(c.courtDocketNumber);
      if (!normalizedCaseDocket) return c;

      const matchedDocket = findMatchingCourtDocket(normalizedCaseDocket, Array.from(notFound));
      if (!matchedDocket) return c;

      notFound.delete(matchedDocket);
      c.courtStatus = nextStatus;
      c.courtStatusNote = `${notePrefix} | raw:${c.courtStatusRaw || '-'} | disp:${c.courtDisposition || '-'}`;
      pushScoreHistory(c, ann);
      c = scoreCamdenCase(c);
      updated.push({
        instrumentNumber: c.instrumentNumber,
        docket: c.courtDocketNumber || '',
        status: c.courtStatus,
        rawStatus: c.courtStatusRaw || '',
        disposition: c.courtDisposition || ''
      });
      return c;
    });

    await fs.writeFile(county.dataFile, JSON.stringify(data, null, 2));
    await writeAnnotations(ann, county);

    console.log(`Reopened ${updated.length} court-status cases by docket (${Array.from(notFound).length} not found)`);
    res.json({
      success: true,
      updatedCount: updated.length,
      updated,
      notFound: Array.from(notFound)
    });
  } catch (error) {
    console.error('Reopen by docket error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.options(COUNTY_API + '/court-status-refresh/advance', cors());
app.post(COUNTY_API + '/court-status-refresh/advance', cors({
  origin: '*',
  allowedHeaders: ['Content-Type', 'X-Auth-Token']
}), (req, res, next) => {
  const token = req.headers['x-auth-token'] || req.query.token;
  if (token === SITE_PASSWORD) next();
  else res.status(401).json({ error: 'Unauthorized' });
}, async (req, res) => {
  const county = countyOf(req);
  try {
    const { batchId, instrumentNumber, status } = req.body || {};
    if (!batchId || !instrumentNumber) {
      return res.status(400).json({ error: 'batchId and instrumentNumber required' });
    }

    const batch = await markCourtRefreshBatchProgress(batchId, instrumentNumber, status, county);
    if (!batch) {
      return res.status(404).json({ error: 'Active batch not found or already completed' });
    }

    res.json({ success: true, batch: summarizeCourtRefreshBatch(batch) });
  } catch (error) {
    console.error('Court refresh advance error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get(COUNTY_API + '/export/csv', (req, res, next) => {
  const token = req.headers['x-auth-token'] || req.query.token;
  if (token === SITE_PASSWORD) next();
  else res.status(401).json({ error: 'Unauthorized' });
}, async (req, res) => {
  const county = countyOf(req);
  // The rebuild below is for the Camden Clerk layout. Other counties export one
  // row per case from the parsed data instead.
  if (county !== CAMDEN) {
    try {
      const data = await readJsonFileSafe(county.dataFile, null);
      if (!data) return res.status(404).json({ error: 'No CSV file found. Upload one first.' });
      const headers = ['Instrument #', 'Recorded', 'Town', 'Block', 'Lot', 'Plaintiff', 'Defendants', 'Property Address',
        'Assessed Value', 'Court Case Status', 'Docket Number'];
      const rows = (data.cases || []).map(c => [
        c.instrumentNumber, c.filingDate, c.town, c.block, c.lot, c.primaryPlaintiff,
        (c.allDefendants || []).join('; '), c.propertyAddress, c.assessedValue, c.courtStatus, c.courtDocketNumber
      ].map(toCSVField).join(','));
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename=${county.key}-lis-pendens.csv`);
      return res.send([headers.map(toCSVField).join(','), ...rows].join('\n'));
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  }
  try {
    let originalCsv;
    try {
      originalCsv = await fs.readFile(county.csvFile, 'utf8');
    } catch (e) {
      return res.status(404).json({ error: 'No CSV file found. Upload one first.' });
    }

    let caseData = {};
    try {
      const content = await fs.readFile(county.dataFile, 'utf8');
      const data = JSON.parse(content);
      (data.cases || []).forEach(c => {
        if (c.instrumentNumber) {
          caseData[c.instrumentNumber] = {
            status: c.courtStatus || '',
            docket: c.courtDocketNumber || ''
          };
        }
      });
    } catch (e) {}

    const lines = originalCsv.split(/\r?\n/);
    const outputLines = [];
    let instrNumIdx = 12;
    let existingCourtStatusIdx = 15;
    let existingCourtDocketIdx = 16;
    let exportColumnMap = null;

    function findHeaderIndex(normalizedHeader, patterns) {
      return normalizedHeader.findIndex(h => patterns.some(pattern => h === pattern || h.includes(pattern)));
    }

    function buildExportColumns(cols) {
      if (!exportColumnMap) return [];
      return exportColumnMap.map(col => (col.idx >= 0 ? (cols[col.idx] || '').trim() : ''));
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;

      if (i === 0) {
        const cols = parseCSVLine(line);
        const normalizedHeader = cols.map(h => (h || '').toLowerCase().replace(/\s+/g, ''));
        exportColumnMap = [
          { label: '', idx: -1 },
          { label: 'Party Code', idx: findHeaderIndex(normalizedHeader, ['partycode']) },
          { label: 'Name', idx: findHeaderIndex(normalizedHeader, ['name']) },
          { label: 'Cross Name', idx: findHeaderIndex(normalizedHeader, ['crossname']) },
          { label: 'Date', idx: findHeaderIndex(normalizedHeader, ['date']) },
          { label: 'Type', idx: findHeaderIndex(normalizedHeader, ['type']) },
          { label: 'Book Type', idx: findHeaderIndex(normalizedHeader, ['booktype']) },
          { label: 'Book', idx: findHeaderIndex(normalizedHeader, ['book']) },
          { label: 'Page', idx: findHeaderIndex(normalizedHeader, ['page']) },
          { label: 'Town', idx: findHeaderIndex(normalizedHeader, ['town']) },
          { label: 'Lot', idx: findHeaderIndex(normalizedHeader, ['lot']) },
          { label: 'Block', idx: findHeaderIndex(normalizedHeader, ['block']) },
          { label: 'Instr#', idx: findHeaderIndex(normalizedHeader, ['instr']) },
          { label: 'Status', idx: findHeaderIndex(normalizedHeader, ['status']) },
          { label: 'Flag', idx: findHeaderIndex(normalizedHeader, ['flag']) }
        ];
        const detectedInstrNumIdx = normalizedHeader.findIndex(h => h.includes('instr'));
        const detectedCourtStatusIdx = normalizedHeader.findIndex(h => h.includes('courtcasestatus'));
        const detectedCourtDocketIdx = normalizedHeader.findIndex(h => h.includes('docketnumber') || h.includes('docket'));
        if (detectedInstrNumIdx >= 0) instrNumIdx = detectedInstrNumIdx;
        if (detectedCourtStatusIdx >= 0) existingCourtStatusIdx = detectedCourtStatusIdx;
        if (detectedCourtDocketIdx >= 0) existingCourtDocketIdx = detectedCourtDocketIdx;
        outputLines.push(
          [...exportColumnMap.map(col => col.label), 'Court Case Status', 'Docket Number']
            .map(toCSVField)
            .join(',')
        );
      } else {
        const cols = parseCSVLine(line);
        const instrNum = (cols[instrNumIdx] || '').trim();
        const baseCols = buildExportColumns(cols);
        const courtInfo = caseData[instrNum] || {};
        const existingStatus = existingCourtStatusIdx >= 0 ? (cols[existingCourtStatusIdx] || '').trim() : '';
        const existingDocket = existingCourtDocketIdx >= 0 ? (cols[existingCourtDocketIdx] || '').trim() : '';
        outputLines.push(
          [...baseCols, courtInfo.status || existingStatus || '', courtInfo.docket || existingDocket || '']
            .map(toCSVField)
            .join(',')
        );
      }
    }

    const csv = outputLines.join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename=${county.key}-lis-pendens.csv`);
    res.send(csv);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get(COUNTY_API + '/export/open-addresses', (req, res, next) => {
  const token = req.headers['x-auth-token'] || req.query.token;
  if (token === SITE_PASSWORD) next();
  else res.status(401).json({ error: 'Unauthorized' });
}, async (req, res) => {
  const county = countyOf(req);
  try {
    const content = await fs.readFile(county.dataFile, 'utf8');
    const data = JSON.parse(content);
    const cases = (data.cases || [])
      .map(scoreCamdenCase)
      .filter(c => ['OPEN', 'REINSTATED'].includes((c.courtStatus || '').toUpperCase()) && c.propertyAddress);

    const headers = ['Instrument Number', 'Address', 'Town', 'Docket Number', 'Plaintiff', 'Defendant'];
    const rows = cases.map(c => ([
      c.instrumentNumber || '',
      c.propertyAddress || '',
      c.town || '',
      c.courtDocketNumber || '',
      c.primaryPlaintiff || '',
      c.primaryDefendant || ''
    ]).map(toCSVField).join(','));

    const csv = [headers.map(toCSVField).join(','), ...rows].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename=${county.key}-open-addresses.csv`);
    res.send(csv);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============== START SERVER ==============

ensureDataDir().then(() => {
  app.listen(PORT, () => {
    console.log(`🚀 Foreclosure Finder server running on port ${PORT}`);
    console.log(`   Open http://localhost:${PORT} in your browser`);
    
    // Schedule automatic jobs
    scheduleNightlySheriffScrape();   // 2 AM ET
    // Philadelphia's lists are two plain pages: read them soon after boot when the
    // last read is missing or over 20 hours old (the nightly scrape reads them too).
    phillySheriff.readStore(PHILLY_SHERIFF_FILE).then(store => {
      if (store.lastFetched && Date.now() - Date.parse(store.lastFetched) < 20 * 3600000) return;
      setTimeout(() => refreshPhillySheriffOnly()
        .then(n => n != null && console.log(`🏛  Philadelphia sheriff lists: ${n} listings`))
        .catch(e => console.warn('Philadelphia sheriff refresh failed:', e.message)), 15 * 1000);
    }).catch(() => {});
    // Philadelphia cards the exact address lookup missed get the fallback matching
    // (condo ranges, St/Ave and direction mix-ups, out-of-town owners) once.
    setTimeout(() => retryPhillyAddresses().catch(e => console.warn('Philadelphia address retry failed:', e.message)), 30 * 1000);
    // First deploy (no outcome file yet) or a restart with pages still queued:
    // start the sheriff outcome batches a minute after boot instead of waiting for 5 AM.
    Promise.all(OUTCOME_COUNTIES.map(c => readJsonFileSafe(c.outcomesFile, null).then(s => ({ c, s }))))
      .then(list => {
        const due = list.filter(({ s }) => !s || (s.lastSummary && s.lastSummary.pending > 0)).map(({ c }) => c);
        if (due.length) setTimeout(() => afterSheriffScrape(due), 60 * 1000);
      }).catch(() => {});
    // scheduleNightlyPipelineScrape();  // 3 AM ET — disabled; pipeline scrape is run manually
  });
});

// ============== SCHEDULED SCRAPING ==============

function scheduleNightlyPipelineScrape() {
  const SCRAPE_HOUR = 3;  // 3 AM
  const TIMEZONE_OFFSET = -5;  // Eastern Time (adjust for daylight saving if needed: -4 for EDT, -5 for EST)
  
  function getNextScrapeTime() {
    const now = new Date();
    const utcHour = now.getUTCHours();
    const targetUTCHour = SCRAPE_HOUR - TIMEZONE_OFFSET;  // Convert 3 AM ET to UTC
    
    let next = new Date(now);
    next.setUTCHours(targetUTCHour, 0, 0, 0);
    
    // If we've passed 3 AM today, schedule for tomorrow
    if (now >= next) {
      next.setDate(next.getDate() + 1);
    }
    
    return next;
  }
  
  function scheduleNext() {
    const nextScrape = getNextScrapeTime();
    const msUntilScrape = nextScrape.getTime() - Date.now();
    
    console.log(`📅 Next scheduled pipeline scrape: ${nextScrape.toLocaleString('en-US', { timeZone: 'America/New_York' })} ET`);
    console.log(`   (in ${Math.round(msUntilScrape / 1000 / 60 / 60 * 10) / 10} hours)`);
    
    setTimeout(async () => {
      console.log(`\n⏰ Starting scheduled 3 AM pipeline scrape...`);
      
      // Check if CSV exists before starting
      try {
        await fs.access(CSV_FILE);
      } catch (e) {
        console.log('   ⚠️ No CSV file found, skipping scheduled scrape');
        scheduleNext();
        return;
      }
      
      // Check if scrape is already in progress
      if (isPipelineScrapingInProgress) {
        console.log('   ⚠️ Scrape already in progress, skipping');
        scheduleNext();
        return;
      }
      
      isPipelineScrapingInProgress = true;
      recorderRefresh.stopRequested = true; // one browser at a time: a running Recorder refresh yields
      pipelineStopRequested = false;
      lastPipelineScrapeStatus = { started: new Date().toISOString(), status: 'running', scheduled: true };
      
      try {
        const cases = await runPipelineScraper({ enableEnrichment: false, shouldStop: pipelineShouldStop });
        const grades = { A: 0, B: 0, C: 0, D: 0, F: 0 };
        const withAddress = cases.filter(c => c.propertyAddress).length;
        cases.forEach(c => grades[c.leadGrade || 'C']++);
        lastPipelineScrapeStatus = { 
          completed: new Date().toISOString(), 
          status: 'completed', 
          casesFound: cases.length,
          withAddress,
          grades,
          scheduled: true 
        };
        console.log(`   ✅ Scheduled scrape complete: ${cases.length} cases (${withAddress} with addresses)`);
        setImmediate(() => runRecorderRefresh('after scheduled scrape'));
      } catch (error) {
        if (error.code === 'SCRAPE_STOPPED') {
          lastPipelineScrapeStatus = { completed: new Date().toISOString(), status: 'stopped', scrapedSoFar: error.scrapedSoFar || 0, scheduled: true };
          console.log('   ⏹️ Scheduled scrape stopped by user');
        } else {
          lastPipelineScrapeStatus = {
            completed: new Date().toISOString(),
            status: 'error',
            error: error.message,
            scheduled: true
          };
          console.log(`   ❌ Scheduled scrape error: ${error.message}`);
        }
      } finally {
        isPipelineScrapingInProgress = false;
        pipelineStopRequested = false;
      }
      
      // Schedule the next one
      scheduleNext();
    }, msUntilScrape);
  }
  
  scheduleNext();
}

function scheduleNightlySheriffScrape() {
  // Camden's CivilView blocks the Render datacenter IP after 24–120 detail
  // fetches/day (per-IP, confirmed 2026-05-26 by a 206/206 control run from
  // a residential IP). Mitigation lives in scrapers/civilview.js: Camden
  // skips detail fetches for listings already enriched in prior runs, so
  // each cron only fetches ~0–15 new listings/day. Cron runs at 5 AM ET.
  const SCRAPE_HOUR = 5;

  // Compute the next instance of SCRAPE_HOUR in America/New_York,
  // returning a UTC Date. Handles DST automatically by deriving the
  // current NY local time from Intl rather than a hard-coded offset.
  function getNextScrapeTime() {
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).formatToParts(now);
    const part = (type) => parseInt(parts.find(p => p.type === type).value, 10);
    const nyNowSec = part('hour') * 3600 + part('minute') * 60 + part('second');
    const targetSec = SCRAPE_HOUR * 3600;
    let waitSec = targetSec - nyNowSec;
    if (waitSec <= 0) waitSec += 24 * 3600;
    return new Date(now.getTime() + waitSec * 1000);
  }

  function scheduleNext() {
    const nextScrape = getNextScrapeTime();
    const msUntilScrape = nextScrape.getTime() - Date.now();

    console.log(`📅 Next scheduled sheriff scrape: ${nextScrape.toLocaleString('en-US', { timeZone: 'America/New_York' })} ET`);
    console.log(`   (in ${Math.round(msUntilScrape / 1000 / 60 / 60 * 10) / 10} hours)`);

    setTimeout(async () => {
      const hour12 = ((SCRAPE_HOUR + 11) % 12) + 1;
      const ampm = SCRAPE_HOUR < 12 ? 'AM' : 'PM';
      console.log(`\n⏰ Starting scheduled ${hour12} ${ampm} ET sheriff scrape...`);
      
      // Check if scrape is already in progress
      if (isScrapingInProgress) {
        console.log('   ⚠️ Sheriff scrape already in progress, skipping');
        scheduleNext();
        return;
      }
      
      isScrapingInProgress = true;
      lastScrapeStatus = { started: new Date().toISOString(), status: 'running', scheduled: true };
      
      try {
        const properties = await runScraper();
        afterSheriffScrape();
        lastScrapeStatus = {
          completed: new Date().toISOString(),
          status: 'completed',
          propertiesFound: properties.length,
          scheduled: true
        };
        console.log(`   ✅ Scheduled sheriff scrape complete: ${properties.length} properties`);
      } catch (error) {
        lastScrapeStatus = {
          completed: new Date().toISOString(),
          status: 'error',
          error: error.message,
          scheduled: true
        };
        console.log(`   ❌ Scheduled sheriff scrape error: ${error.message}`);
      } finally {
        isScrapingInProgress = false;
      }
      
      // Schedule the next one
      scheduleNext();
    }, msUntilScrape);
  }
  
  scheduleNext();
}
