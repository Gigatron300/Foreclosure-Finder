// Philadelphia mortgage foreclosure pipeline.
//
// Cases come from the Philadelphia Docket Lookup Tampermonkey script
// (scrapers/philly-docket-tampermonkey.user.js), which reads each case's
// Civil Docket Report in the user's own browser and posts a summary here.
// This module turns those summaries into cards shaped like the NJ cards
// (instrumentNumber = the court's 9-digit Case ID) and fills in property
// facts from the city's open data (OPA properties via phl.carto.com).

const Docket = require('./philly-docket-tampermonkey.user.js');
const { classifyDefendant } = require('./camden-enrichment');

const CARTO_URL = 'https://phl.carto.com/api/v2/sql';
const OPA_FIELDS = [
  'parcel_number', 'location', 'unit', 'owner_1', 'owner_2', 'market_value', 'sale_price', 'sale_date',
  'total_livable_area', 'number_of_bedrooms', 'number_of_bathrooms', 'number_stories', 'year_built',
  'category_code_description', 'building_code_description', 'zip_code', 'mailing_street', 'mailing_city_state',
  'ST_Y(the_geom) AS lat', 'ST_X(the_geom) AS lng'
].join(', ');

const SUFFIX = {
  STREET: 'ST', ST: 'ST', AVENUE: 'AVE', AVE: 'AVE', AV: 'AVE', ROAD: 'RD', RD: 'RD', BOULEVARD: 'BLVD', BLVD: 'BLVD',
  DRIVE: 'DR', DR: 'DR', LANE: 'LN', LN: 'LN', PLACE: 'PL', PL: 'PL', TERRACE: 'TER', TER: 'TER', COURT: 'CT', CT: 'CT',
  PARKWAY: 'PKWY', PKWY: 'PKWY', CIRCLE: 'CIR', CIR: 'CIR', SQUARE: 'SQ', WAY: 'WAY', PIKE: 'PIKE', WALK: 'WALK', ALLEY: 'ALY'
};
const DIRS = { NORTH: 'N', SOUTH: 'S', EAST: 'E', WEST: 'W', N: 'N', S: 'S', E: 'E', W: 'W' };

// "4529 NORTH 19TH STREET" -> "4529 N 19TH ST", the way OPA writes `location`.
function normalizeStreet(raw) {
  let s = String(raw || '').toUpperCase()
    .replace(/[.,#]/g, ' ')
    .replace(/\b(APT|APARTMENT|UNIT|FL|FLOOR|STE|SUITE)\b.*$/, '')
    .replace(/\s+/g, ' ').trim();
  const parts = s.split(' ');
  if (parts.length < 2) return s;
  // House-number ranges ("1234-36 X ST") keep the first number.
  parts[0] = parts[0].replace(/-.*$/, '');
  if (DIRS[parts[1]] && parts.length > 2) parts[1] = DIRS[parts[1]];
  const last = parts.length - 1;
  if (SUFFIX[parts[last]]) parts[last] = SUFFIX[parts[last]];
  return parts.join(' ');
}

function sqlQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

async function carto(q) {
  const url = CARTO_URL + '?q=' + encodeURIComponent(q);
  const resp = await fetch(url, { headers: { 'User-Agent': 'foreclosure-finder/1.0' } });
  const text = await resp.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Error(`City property data returned HTTP ${resp.status}`); }
  if (!resp.ok || data.error) throw new Error('City property data: ' + (data.error ? [].concat(data.error).join(' ') : resp.status));
  return data.rows || [];
}

// Looks up many addresses at once. Returns { normalizedStreet: opaRow }.
async function lookupOpa(streets) {
  const wanted = Array.from(new Set(streets.map(normalizeStreet).filter(s => /^\d+\s+\S/.test(s))));
  const found = {};
  for (let i = 0; i < wanted.length; i += 60) {
    const chunk = wanted.slice(i, i + 60);
    const rows = await carto(`SELECT ${OPA_FIELDS} FROM opa_properties_public WHERE location IN (${chunk.map(sqlQuote).join(',')})`);
    for (const r of rows) {
      // Condos share a location; keep the first (lowest unit) unless one has no unit.
      if (!found[r.location] || (!r.unit && found[r.location].unit)) found[r.location] = r;
    }
  }
  return found;
}

function surnames(names) {
  const out = new Set();
  for (const n of names) {
    const first = String(n || '').toUpperCase().split(/[,\s]+/).filter(Boolean)[0];
    if (first && first.length > 2) out.add(first);
  }
  return out;
}

// Does the city's owner of record share a surname with any defendant?
function ownerMatches(opa, defendants) {
  if (!opa) return null;
  const owner = ((opa.owner_1 || '') + ' ' + (opa.owner_2 || '')).toUpperCase();
  const names = surnames(defendants);
  if (!names.size) return null;
  for (const s of names) if (new RegExp('\\b' + s.replace(/[^A-Z]/g, '') + '\\b').test(owner)) return true;
  return false;
}

function titleCase(s) {
  return String(s || '').toLowerCase().replace(/\b[a-z]/g, ch => ch.toUpperCase());
}

function isoFromFiled(filed) {
  // "March 05th, 2026" -> 2026-03-05
  const t = Date.parse(String(filed || '').replace(/(\d+)(st|nd|rd|th)/, '$1'));
  return isNaN(t) ? '' : new Date(t).toISOString().slice(0, 10);
}

function usDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  return `${m}/${d}/${y}`;
}

// The docket history the script sends ({ d, t, x, a }) back into parser entries.
function historyEntries(history) {
  return (history || []).map(h => ({ date: h.d || '', type: h.t || '', text: h.x || '', amount: h.a || '' }));
}

// Stage number from a summary without docket history (e.g. an exported CSV row).
const STAGE_NUMBERS = { 'Filed / serving owner': 1, 'In conciliation': 2, 'Released to proceed': 3, 'Judgment requested': 4, 'Judgment entered': 5, 'Writ of execution': 6, 'Sheriff sale listed': 7 };
function stageNumberOf(summary) {
  if (Number(summary.stageNumber) >= 0 && summary.stageNumber !== '' && summary.stageNumber != null) return Number(summary.stageNumber);
  const label = String(summary.stage || '').replace(/\s*\(paused.*$/, '');
  if (/^closed$/i.test(label)) return 0;
  return STAGE_NUMBERS[label] || 1;
}

function caseStatusFrom(stage) {
  if (stage.stageNumber === 0) return 'CLOSED';
  if (/paused: bankruptcy/i.test(stage.stage)) return 'STAY';
  return 'OPEN';
}

// Builds (or refreshes) a card from one docket summary. `prev` is the stored
// card for the same case, whose property facts are kept.
function buildCase(summary, prev = null) {
  const caseId = String(summary.caseId || '').trim();
  const defendants = String(summary.defendants || '').split(';').map(s => s.trim()).filter(Boolean);
  const plaintiffs = String(summary.plaintiff || '').split(';').map(s => s.trim()).filter(Boolean);
  const entries = historyEntries(summary.history);
  const stage = entries.length
    ? Docket.classifyCase({ status: summary.status, entries, parties: summary.defenseAttorney ? [{ type: 'ATTORNEY FOR DEFENDANT' }] : [] })
    : { stage: summary.stage || '', stageNumber: stageNumberOf(summary), urgency: summary.urgency || 'NONE', signals: summary.signals || '', conferences: Number(summary.conferences) || 0 };
  // Keep the script's own reading of signals that need the parties list (lawyer).
  if (summary.signals && /Owner has a lawyer/.test(summary.signals) && !/Owner has a lawyer/.test(stage.signals)) {
    stage.signals = [stage.signals, 'Owner has a lawyer'].filter(Boolean).join('; ');
  }
  const filedISO = isoFromFiled(summary.filed) || (prev && prev.filingDateISO) || '';
  const zip = (String(summary.cityStateZip || '').match(/\b(\d{5})(?:-\d{4})?\b/) || [])[1] || '';
  const inPhilly = /PHILADELPHIA/i.test(summary.cityStateZip || '');
  const actions = entries.map(e => ({ filedDate: e.date, docketText: e.type + (e.text ? ': ' + e.text : '') }));
  const latest = actions[actions.length - 1] || null;
  const prevActionCount = prev ? (prev.courtCaseActionCount || 0) : 0;

  const c = Object.assign({}, prev || {}, {
    county: 'philadelphia',
    state: 'PA',
    instrumentNumber: caseId,
    courtDocketNumber: caseId,
    town: 'PHILADELPHIA',
    // The defendant's address; only trusted as the property when it is in Philadelphia.
    docketAddress: [summary.street, summary.cityStateZip].filter(Boolean).join(', '),
    primaryPlaintiff: plaintiffs[0] || '',
    plaintiffs,
    primaryDefendant: defendants[0] || '',
    allDefendants: defendants,
    defendants,
    plaintiffType: 'MORTGAGE',
    defendantType: classifyDefendant(defendants[0] || ''),
    filingDateISO: filedISO,
    filingDate: usDate(filedISO),
    daysSinceFiling: filedISO ? Math.max(0, Math.floor((Date.now() - Date.parse(filedISO)) / 86400000)) : 0,
    courtStatus: caseStatusFrom(stage),
    courtStatusRaw: summary.status || '',
    courtCaseType: summary.caseType || '',
    courtCaseCaption: plaintiffs[0] ? `${plaintiffs[0]} vs ${defendants[0] || ''}` : '',
    courtFiledDate: usDate(filedISO),
    courtCaseActions: actions,
    courtCaseActionsText: actions.map(a => a.docketText).join(' | '),
    courtCaseActionCount: actions.length || summary.entryCount || 0,
    courtLatestActionText: latest ? latest.docketText : (summary.latestEntry || ''),
    courtLatestActionDate: latest ? latest.filedDate : (summary.latestEntryDate || ''),
    courtActionChanged: !!prev && actions.length > prevActionCount,
    courtCheckedAt: new Date().toISOString(),
    phl: {
      stage: stage.stage,
      stageNumber: stage.stageNumber,
      urgency: stage.urgency,
      signals: stage.signals ? stage.signals.split('; ').filter(Boolean) : [],
      conferences: stage.conferences || 0,
      hearing: summary.hearing || '',
      nextEvent: summary.nextEvent || '',
      nextEventDate: summary.nextEventDate || '',
      complaintAmount: Number(summary.complaintAmount) || null,
      judgmentAmount: Number(summary.judgmentAmount) || null,
      deceasedOwner: summary.deceasedOwner === 'YES' || defendants.some(d => /DECEASED|HEIRS|ESTATE OF/i.test(d)),
      ownerOccupied: !/NOT RESIDENTIAL OWNER/i.test(summary.caseType || ''),
      reverseMortgage: /REVERSE/i.test(summary.caseType || ''),
      plaintiffFirm: summary.plaintiffFirm || '',
      servicer: summary.plaintiffServicer || '',
      docketInPhilly: inPhilly
    }
  });
  if (inPhilly && summary.street) {
    // A new docket address means the property facts must be looked up again.
    if (!prev || prev.docketStreet !== summary.street) {
      c.docketStreet = summary.street;
      c.propertyAddress = titleCase(normalizeStreet(summary.street));
      c.uspsZip = zip;
      c.opaChecked = false;
    }
  } else if (!prev || !prev.propertyAddress) {
    c.docketStreet = summary.street || '';
    c.propertyAddress = '';
    c.opaChecked = false;
  }
  return c;
}

// Fills property facts from OPA for cards that have an address and were not checked yet.
async function enrichWithOpa(cases, { force = false } = {}) {
  const todo = cases.filter(c => c.propertyAddress && (force || !c.opaChecked));
  if (!todo.length) return { checked: 0, matched: 0 };
  const found = await lookupOpa(todo.map(c => c.propertyAddress));
  let matched = 0;
  for (const c of todo) {
    const opa = found[normalizeStreet(c.propertyAddress)];
    c.opaChecked = true;
    if (!opa) { c.opa = null; continue; }
    matched++;
    c.opa = {
      parcel: opa.parcel_number,
      owner: [opa.owner_1, opa.owner_2].filter(Boolean).join(' & '),
      marketValue: opa.market_value || null,
      livableArea: opa.total_livable_area || null,
      beds: opa.number_of_bedrooms || null,
      baths: opa.number_of_bathrooms || null,
      stories: opa.number_stories || null,
      category: opa.category_code_description || '',
      building: opa.building_code_description || '',
      mailing: [opa.mailing_street, opa.mailing_city_state].filter(Boolean).join(', ')
    };
    c.ownerOfRecord = c.opa.owner;
    c.assessedValue = opa.market_value || null;
    c.yearConstructed = opa.year_built ? Number(opa.year_built) || null : null;
    c.buildingDesc = titleCase(opa.building_code_description || opa.category_code_description || '');
    c.lastSalePrice = opa.sale_price > 100 ? opa.sale_price : null;
    c.lastSaleDate = opa.sale_price > 100 && opa.sale_date ? usDate(String(opa.sale_date).slice(0, 10)) : null;
    c.uspsZip = opa.zip_code ? String(opa.zip_code).slice(0, 5) : c.uspsZip;
    c.lat = opa.lat;
    c.lng = opa.lng;
    c.propertyAddress = titleCase(opa.location);
    c.ownerMatchesDefendant = ownerMatches(opa, c.allDefendants || []);
  }
  return { checked: todo.length, matched };
}

// Urgency and reasons for a Philadelphia card, replacing the NJ docket reading.
function phillyUrgency(c) {
  const p = c.phl || {};
  if (c.courtStatus === 'CLOSED') return { urgencyLevel: 'NONE', urgencyReasons: [], buyerWarning: '' };
  const reasons = [p.stage].concat(p.signals || []).filter(Boolean);
  const level = p.urgency || 'NONE';
  return {
    urgencyLevel: level,
    urgencyReasons: reasons,
    buyerWarning: level === 'HIGH' ? 'High urgency: compressed buyer timeline' : level === 'MEDIUM' ? 'Moderate urgency: watch buyer timeline' : ''
  };
}

// Seller-likelihood points on top of the shared score, for facts only Philadelphia cards carry.
function phillyScoreAdjust(c) {
  const p = c.phl || {};
  let pts = 0;
  const why = [];
  if (p.deceasedOwner) { pts += 10; why.push('Deceased owner / heirs (+10)'); }
  if ((p.signals || []).some(s => /not found/i.test(s))) { pts += 6; why.push('Owner not found at service (+6)'); }
  const equity = c.opa && c.opa.marketValue && p.complaintAmount ? c.opa.marketValue - p.complaintAmount : null;
  if (equity != null && equity > 0 && c.opa.marketValue && equity / c.opa.marketValue >= 0.4) { pts += 6; why.push('Large equity cushion (+6)'); }
  if ((p.signals || []).some(s => /lawyer|contested/i.test(s))) { pts -= 6; why.push('Owner contesting (-6)'); }
  if ((p.stageNumber || 0) >= 3) { pts += 4; why.push('Past conciliation (+4)'); }
  return { pts, why };
}

function gradeFromScore(score) {
  if (score >= 80) return 'A';
  if (score >= 65) return 'B';
  if (score >= 50) return 'C';
  if (score >= 35) return 'D';
  return 'F';
}
const GRADE_LABEL = { A: 'Very High', B: 'High', C: 'Moderate', D: 'Low', F: 'Very Low' };

// A case whose house is on the Sheriff's sale list (matched by OPA number).
// Mortgage list: stage 7, Sheriff sale listed, high urgency. Tax list: the house can
// still be sold for the city's taxes, so it's flagged and at least medium urgency.
const URGENCY_RANK = { NONE: 0, LOW: 1, MEDIUM: 2, HIGH: 3 };
function withSheriffListing(c, listing) {
  if (!listing || c.courtStatus === 'CLOSED') return c;
  const p = Object.assign({}, c.phl || {});
  p.sheriffSale = { salesDate: listing.salesDate, status: listing.status, saleType: listing.saleType, saleKind: listing.saleKind, sheriffNumber: listing.sheriffNumber };
  const signal = (listing.saleKind === 'tax' ? 'On tax sale list' : 'On sheriff sale list') + (listing.salesDate ? ' (' + listing.salesDate + ')' : '');
  p.signals = (p.signals || []).filter(x => !/^On (tax|sheriff) sale list/.test(x)).concat(signal);
  if (listing.saleKind === 'tax') {
    if ((URGENCY_RANK[p.urgency] || 0) < 2) p.urgency = 'MEDIUM';
  } else if ((p.stageNumber || 0) < 7) {
    p.stageNumber = 7;
    p.stage = 'Sheriff sale listed';
    p.urgency = 'HIGH';
  }
  return Object.assign({}, c, { phl: p });
}

// Applies the Philadelphia urgency and score points to a card already scored by
// the shared scoreCamdenCase.
function finishPhillyScore(scored) {
  const adj = phillyScoreAdjust(scored);
  const score = Math.max(0, Math.min(100, (scored.sellerScore || 0) + adj.pts));
  const grade = gradeFromScore(score);
  return Object.assign({}, scored, phillyUrgency(scored), {
    sellerScore: score,
    sellerGrade: grade,
    sellerLikelihood: GRADE_LABEL[grade],
    sellerFactors: (scored.sellerFactors || []).concat(adj.why.length ? [{ text: 'P Philadelphia: ' + adj.why.join(', '), impact: adj.pts }] : []),
    // The NJ countdown badge rests on NJ's writ deadline; Philadelphia shows the sale date on its tag instead.
    daysUntilSale: null,
    daysUntilSaleEst: null
  });
}

// The map reads coordinates straight off the card (they come with the OPA record).
const coordsLookup = {
  coordsForCase: c => (c && Number.isFinite(c.lat) && Number.isFinite(c.lng)) ? [c.lat, c.lng] : null,
  pendingLookups: () => ({ parcels: [], addresses: [] }),
  fillCoords: async () => {}
};

module.exports = { carto, sqlQuote, OPA_FIELDS, normalizeStreet, lookupOpa, buildCase, enrichWithOpa, phillyUrgency, phillyScoreAdjust, finishPhillyScore, withSheriffListing, ownerMatches, coordsLookup };
