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

// Bumped when the fallback matching changes, so cards it missed are tried again once.
const LOOSE_VERSION = 2;

// "110-30 BYBERRY RD" -> { from: 110, to: 130, dir: '', name: 'BYBERRY', suffix: 'RD' }.
function parseLocation(raw) {
  const parts = String(raw || '').toUpperCase().replace(/[.,#]/g, ' ')
    .replace(/\b(APT|APARTMENT|UNIT|FL|FLOOR|STE|SUITE)\b.*$/, '').replace(/^(\S+)\s+1\/2\b/, '$1').replace(/\s+/g, ' ').trim().split(' ');
  const m = /^(\d+)(?:-(\d+))?[A-Z]?$/.exec(parts[0] || '');
  if (!m || parts.length < 2) return null;
  const from = Number(m[1]);
  let to = from;
  // "110-30" is 110 to 130: the second number replaces the first one's last digits.
  if (m[2]) to = Number(m[1].slice(0, Math.max(0, m[1].length - m[2].length)) + m[2]);
  let rest = parts.slice(1);
  let dir = '';
  if (rest.length > 1 && DIRS[rest[0]]) { dir = DIRS[rest[0]]; rest = rest.slice(1); }
  let suffix = '';
  if (rest.length > 1 && SUFFIX[rest[rest.length - 1]]) { suffix = SUFFIX[rest[rest.length - 1]]; rest = rest.slice(0, -1); }
  if (!rest.length) return null;
  return { from, to: to >= from ? to : from, dir, name: rest.join(' '), suffix };
}

function opaFacts(c, opa, how, note) {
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
  c.propertyAddress = titleCase(opa.location) + (how !== 'exact' && opa.unit ? ' Unit ' + String(opa.unit).replace(/^0+(?=.)/, '') : '');
  c.ownerMatchesDefendant = ownerMatches(opa, c.allDefendants || []);
  c.opaMatch = how;
  c.opaMatchNote = note || '';
}

function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}
// Street names that are probably the same street misspelled: "WOODENBRIDGE" / "WOODEN BRIDGE",
// "MASTERS" / "MASTER", "WILLIARD" / "WILLARD", "CAROLL" / "CARROLL". Numbered streets must match.
function sameStreetName(a, b) {
  const x = String(a || '').replace(/[^A-Z0-9]/g, ''), y = String(b || '').replace(/[^A-Z0-9]/g, '');
  if (!x || !y) return false;
  if (x === y) return true;
  if (/\d/.test(x) || /\d/.test(y)) return false;
  if (Math.min(x.length, y.length) < 4 || x[0] !== y[0]) return false;
  return editDistance(x, y) <= (Math.max(x.length, y.length) >= 8 ? 2 : 1);
}

// One OPA row per parcel, keeping the closest street spelling first.
function pickLoose(rows, want, defendants) {
  const owned = rows.filter(r => ownerMatches(r, defendants));
  const parcels = new Set(rows.map(r => r.parcel_number));
  // A condo building or two streets with the same name: only the defendant's own unit will do.
  if (parcels.size > 1) return owned.length === 1 ? owned[0] : null;
  return rows[0] || null;
}

// The docket's street did not match OPA exactly. Try the same house number on the same
// street name, ignoring the direction and suffix ("S Farragut Ter" is OPA's
// "FARRAGUT TER", "Devereaux St" is "DEVEREAUX AVE"), and house-number ranges
// ("110 Byberry Rd" sits in condo building "110-30 BYBERRY RD").
async function looseLookup(cases) {
  const byName = new Map();
  for (const c of cases) {
    const want = parseLocation(c.docketStreet || c.propertyAddress);
    if (!want) continue;
    c._want = want;
    if (!byName.has(want.name)) byName.set(want.name, []);
    byName.get(want.name).push(c);
  }
  const names = Array.from(byName.keys());
  for (let i = 0; i < names.length; i += 25) {
    const chunk = names.slice(i, i + 25);
    const where = chunk.map(n => `location LIKE ${sqlQuote('% ' + n + ' %')} OR location LIKE ${sqlQuote('% ' + n)}`).join(' OR ');
    // Only the hundred blocks asked for, so long streets don't return thousands of rows.
    const blocks = new Set();
    for (const n of chunk) for (const c of byName.get(n)) blocks.add(String(Math.floor(c._want.from / 100) || ''));
    const blockWhere = Array.from(blocks).map(b => b ? `location LIKE ${sqlQuote(b + '%')}` : `location ~ '^[0-9]{1,2}[^0-9]'`).join(' OR ');
    const rows = await carto(`SELECT ${OPA_FIELDS} FROM opa_properties_public WHERE (${where}) AND (${blockWhere})`);
    const parsed = rows.map(r => ({ r, loc: parseLocation(r.location) })).filter(x => x.loc);
    for (const n of chunk) {
      for (const c of byName.get(n)) {
        const want = c._want;
        const hits = parsed.filter(x => x.loc.name === want.name && want.from >= x.loc.from && want.from <= x.loc.to);
        // Closest spelling first: same direction, then same suffix, then exact number.
        const rank = x => (want.dir && x.loc.dir === want.dir ? 0 : want.dir || x.loc.dir ? 1 : 0) * 4
          + (x.loc.suffix === want.suffix ? 0 : 2) + (x.loc.from === want.from ? 0 : 1);
        hits.sort((a, b) => rank(a) - rank(b));
        const best = hits.length ? rank(hits[0]) : null;
        const opa = pickLoose(hits.filter(x => rank(x) === best).map(x => x.r), want, c.allDefendants || [])
          || pickLoose(hits.map(x => x.r), want, c.allDefendants || []);
        if (opa) opaFacts(c, opa, 'street', 'Docket address "' + (c.docketStreet || c.propertyAddress) + '" matched to the city record for ' + titleCase(opa.location) + (opa.unit ? ' Unit ' + opa.unit : ''));
      }
    }
  }
  for (const c of cases) delete c._want;
}

// The street name itself is misspelled on the docket. Look at every OPA address with
// the same house number in the docket's ZIP code and take the one whose street name is
// nearly the same; two such streets need the defendant as owner to decide.
async function misspelledLookup(cases) {
  for (const c of cases) {
    const want = parseLocation(c.docketStreet || c.propertyAddress);
    const zip = String(c.uspsZip || '').slice(0, 5);
    if (!want || !/^\d{5}$/.test(zip)) continue;
    const rows = await carto(`SELECT ${OPA_FIELDS} FROM opa_properties_public WHERE location LIKE ${sqlQuote(want.from + '%')} AND zip_code LIKE ${sqlQuote(zip + '%')} LIMIT 400`);
    const hits = rows.map(r => ({ r, loc: parseLocation(r.location) }))
      .filter(x => x.loc && want.from >= x.loc.from && want.from <= x.loc.to && sameStreetName(x.loc.name, want.name)).map(x => x.r);
    const opa = pickLoose(hits, want, c.allDefendants || []);
    if (opa) opaFacts(c, opa, 'street', 'Docket address "' + (c.docketStreet || c.propertyAddress) + '" looks misspelled; matched to the city record for ' + titleCase(opa.location) + (opa.unit ? ' Unit ' + opa.unit : ''));
  }
}

// OPA owner names to look up for a case's defendants: "RODGERS, CONOR T" -> "RODGERS CONOR".
// A deceased owner's entry keeps the surname first and the first name after the comma:
// "GUNBY DECEASED MORTGAGOR AND OWNER ESTATE OF, LUCILLE" -> "GUNBY, LUCILLE".
function estateName(d) {
  const m = /^([A-Z'-]+)\b.*\b(DECEASED|ESTATE)\b.*,\s*([A-Z][A-Z'-]+)/.exec(d);
  return m && !/UNKNOWN/.test(d) ? m[1] + ', ' + m[3] : d;
}
function ownerKeys(defendants) {
  return Array.from(new Set((defendants || []).map(d => estateName(String(d || '').toUpperCase().trim()))
    .filter(d => !/UNKNOWN|HEIR|ESTATE|DECEASED|OCCUPANT|UNITED STATES|SECRETARY|CITY OF|COMMONWEALTH|LLC|INC\b|BANK|TRUST/.test(d))
    .map(d => d.split(',').map(x => x.trim()).filter(Boolean))
    .filter(p => p.length >= 2 && p[0].length > 1 && p[1].length > 1)
    .map(p => (p[0].replace(/\s+(JR|SR|II|III|IV)$/, '') + ' ' + p[1].split(/\s+/)[0]).replace(/[^A-Z' -]/g, '')))).slice(0, 4);
}
async function ownedBy(defendants) {
  const keys = ownerKeys(defendants);
  if (!keys.length) return [];
  const where = keys.map(n => `owner_1 LIKE ${sqlQuote(n + '%')} OR owner_2 LIKE ${sqlQuote(n + '%')}`).join(' OR ');
  return carto(`SELECT ${OPA_FIELDS} FROM opa_properties_public WHERE ${where} LIMIT 60`);
}

// Still no match for a Philadelphia docket address: the defendants' own houses on the
// same (or nearly the same) street, nearest house number first, within 20 numbers.
// "4130 Comly St" is the owner's 4128 Comly St; "2469 S Caroll St" is 2649 Carroll St
// (digits swapped), taken when it is the only house the defendant owns on that street.
async function ownedOnStreetLookup(cases) {
  for (const c of cases) {
    const want = parseLocation(c.docketStreet || c.propertyAddress);
    if (!want) continue;
    const rows = (await ownedBy(c.allDefendants)).map(r => ({ r, loc: parseLocation(r.location) }))
      .filter(x => x.loc && sameStreetName(x.loc.name, want.name));
    if (!rows.length) continue;
    const gap = x => want.from < x.loc.from ? x.loc.from - want.from : want.from > x.loc.to ? want.from - x.loc.to : 0;
    rows.sort((a, b) => gap(a) - gap(b));
    const parcels = new Set(rows.map(x => x.r.parcel_number));
    const near = rows.filter(x => gap(x) <= 20);
    const pick = near.length && (near.length === 1 || gap(near[0]) < gap(near[1])) ? near[0] : parcels.size === 1 ? rows[0] : null;
    let chosen = pick ? pick.r : await plaintiffPick(c, rows.map(x => x.r));
    // A landlord with several houses: a house at another number only counts when the
    // plaintiff's mortgage is recorded on it (4130 Comly St is not the owner's 4128
    // Comly St when the plaintiff's mortgages are on his other houses).
    if (pick && gap(pick) > 0 && (await ownedBy(c.allDefendants)).map(r => r.parcel_number).filter((v, i, a) => a.indexOf(v) === i).length > 1
        && !(await plaintiffOn(c, pick.r.parcel_number))) chosen = null;
    if (chosen) opaFacts(c, chosen, 'owner', 'Docket address "' + (c.docketStreet || c.propertyAddress) + '" is not in the city records; the defendant owns ' + titleCase(chosen.location) + (chosen.unit ? ' Unit ' + chosen.unit : '') + ' on that street' + (pick ? '' : ', the one with a mortgage recorded to the plaintiff'));
  }
}

// The docket address is outside Philadelphia (often the owner's mailing address).
// Look the defendant up by name in OPA; only a single parcel counts as a match.
async function ownerLookup(cases) {
  for (const c of cases) {
    const rows = await ownedBy(c.allDefendants);
    const parcels = new Set(rows.map(r => r.parcel_number));
    if (parcels.size === 1) opaFacts(c, rows[0], 'owner', 'Docket address is outside Philadelphia ("' + c.docketAddress + '"); the defendant owns one Philadelphia property, ' + titleCase(rows[0].location) + (rows[0].unit ? ' Unit ' + rows[0].unit : ''));
    else {
      const byLender = await plaintiffPick(c, rows);
      if (byLender) opaFacts(c, byLender, 'owner', 'Docket address is outside Philadelphia ("' + c.docketAddress + '"); of the defendant\'s ' + parcels.size + ' Philadelphia properties, ' + titleCase(byLender.location) + ' has a mortgage recorded to the plaintiff');
    }
  }
}

// ---- lender names: do two names share a distinctive word ("CROSSCOUNTRY", "CITIZENS")?
const GENERIC = new Set(('BANK NATIONAL ASSOCIATION ASSN NA N A TRUST TRUSTEE TR AS FOR THE OF AND LLC INC CORP CORPORATION CO COMPANY ' +
  'MORTGAGE MORTGAGES LOAN LOANS SERVICING SERVICES FINANCIAL FINANCE FUNDING HOME HOMES FEDERAL SAVINGS FSB US U S USA ' +
  'AMERICA AMERICAN CAPITAL GROUP LP L P ITS SUCCESSORS ASSIGNS SOLELY INDIVIDUALLY BUT OWNER SERIES CERTIFICATES ' +
  'CERTIFICATEHOLDERS PASS THROUGH ASSET BACKED SECURITIES ELECTRONIC REGISTRATION SYSTEMS NOMINEE INVESTMENT D B A DBA').split(' '));
// Banks whose names are all generic words get a word of their own: "U.S. BANK TRUST N.A."
// and "US BANK NATIONAL ASSOCIATION" both become USBANK.
const BANK_NAMES = [[/\bU\s?S\s+BANK\b/g, ' USBANK '], [/\bBANK\s+OF\s+AMERICA\b/g, ' BOFA '], [/\bFEDERAL\s+NATIONAL\s+MORTGAGE\b/g, ' FANNIEMAE '],
  [/\bFEDERAL\s+HOME\s+LOAN\s+MORTGAGE\b/g, ' FREDDIEMAC '], [/\bHOUSING\s+AND\s+URBAN\s+DEVELOPMENT\b/g, ' HUD ']];
const distinct = s => {
  let t = String(s || '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ');
  for (const [re, w] of BANK_NAMES) t = t.replace(re, w);
  return new Set(t.split(/\s+/).filter(x => x.length > 1 && !GENERIC.has(x)));
};
function namesMatch(a, b) {
  const A = distinct(a), B = distinct(b);
  for (const t of A) if (B.has(t)) return true;
  return false;
}
const plaintiffNames = c => (c.plaintiffs || [c.primaryPlaintiff]).concat((c.phl && c.phl.servicer) || []).filter(Boolean);

// The defendant owns several Philadelphia properties: the one with a mortgage (or an
// assignment) recorded to the plaintiff is the one being foreclosed. Null unless
// exactly one property has one.
async function plaintiffPick(c, rows) {
  const parcels = [...new Set(rows.map(r => r.parcel_number))];
  const who = plaintiffNames(c);
  if (parcels.length < 2 || parcels.length > 60 || !who.length) return null;
  const recs = await carto(`SELECT opa_account_num, grantees FROM rtt_summary WHERE opa_account_num IN (${parcels.map(sqlQuote).join(',')}) AND document_type IN ('MORTGAGE','ASSIGNMENT OF MORTGAGE')`);
  const hit = new Set(recs.filter(r => who.some(w => namesMatch(w, r.grantees))).map(r => r.opa_account_num));
  return hit.size === 1 ? rows.find(r => r.parcel_number === [...hit][0]) : null;
}

// Is a mortgage or assignment to the plaintiff recorded on this parcel?
async function plaintiffOn(c, parcel) {
  const who = plaintiffNames(c);
  if (!who.length) return false;
  const recs = await carto(`SELECT grantees FROM rtt_summary WHERE opa_account_num = ${sqlQuote(parcel)} AND document_type IN ('MORTGAGE','ASSIGNMENT OF MORTGAGE')`);
  return recs.some(r => who.some(w => namesMatch(w, r.grantees)));
}

// ---- docket addresses that are an apartment, an office or someone else's building
const BUILDING_VERSION = 1;
const BIG_BUILDING = /APARTMENT|COMMERCIAL|INDUSTRIAL|OFFICE|HOTEL|MIXED/i;
// "2217 N. 51ST ST., APT B3, PHILADELPHIA PA 19131" -> "B3"
function docketUnit(c) {
  const parts = String(c.docketAddress || '').split(/\s*,\s*/);
  for (const p of parts.slice(1)) {
    const m = /^(?:APT|APARTMENT|UNIT|SUITE|STE|FL|FLOOR|RM|ROOM|#)\.?\s*#?\s*([A-Z0-9-]+)\b/i.exec(p);
    if (m) return m[1].toUpperCase();
  }
  return '';
}
const sameUnit = (a, b) => String(a || '').replace(/[^A-Z0-9]/gi, '').replace(/^0+/, '').toUpperCase() === String(b || '').replace(/[^A-Z0-9]/gi, '').replace(/^0+/, '').toUpperCase();
function clearOpaFacts(c, note) {
  c.opa = null;
  ['ownerOfRecord', 'assessedValue', 'yearConstructed', 'lastSalePrice', 'lastSaleDate', 'lat', 'lng', 'ownerMatchesDefendant', 'opaMatch'].forEach(k => { c[k] = null; });
  c.buildingDesc = '';
  c.opaMatchNote = '';
  c.opaNotProperty = note;
}
// The docket address matched a city record the defendant doesn't own, and it is a unit
// ("APT B3") or a big building (apartments, offices). That is where the defendant lives
// or gets mail, not the mortgaged house. Take the defendant's own unit in a condo
// building, else the one Philadelphia property they own; else show no property facts.
async function buildingCheck(cases) {
  for (const c of cases) {
    const unit = docketUnit(c);
    const category = (c.opa && (c.opa.category + ' ' + c.opa.building)) || '';
    if (c.ownerMatchesDefendant !== false || !(unit || BIG_BUILDING.test(category))) continue;
    const where = titleCase(c.opa.owner || 'someone else');
    const docket = (c.docketStreet || c.propertyAddress) + (unit ? ' Unit ' + unit : '');
    // A condo building: each unit is its own city record.
    const loc = (c.propertyAddress || '').toUpperCase();
    const units = loc ? (await carto(`SELECT ${OPA_FIELDS} FROM opa_properties_public WHERE location = ${sqlQuote(normalizeStreet(loc))} AND unit IS NOT NULL LIMIT 400`)) : [];
    const mine = units.find(r => unit && sameUnit(r.unit, unit) && ownerMatches(r, c.allDefendants || []))
      || (units.filter(r => ownerMatches(r, c.allDefendants || [])).length === 1 ? units.find(r => ownerMatches(r, c.allDefendants || [])) : null);
    if (mine) { opaFacts(c, mine, 'street', 'Docket address "' + docket + '" is a unit in a building; matched to the defendant\'s own unit'); c.opaNotProperty = ''; continue; }
    const rows = await ownedBy(c.allDefendants);
    const parcels = new Set(rows.map(r => r.parcel_number));
    if (parcels.size === 1) {
      opaFacts(c, rows[0], 'owner', 'Docket address "' + docket + '" is in a building owned by ' + where + '; the defendant owns one Philadelphia property, ' + titleCase(rows[0].location) + (rows[0].unit ? ' Unit ' + rows[0].unit : ''));
      c.opaNotProperty = '';
      continue;
    }
    const byLender = await plaintiffPick(c, rows);
    if (byLender) {
      opaFacts(c, byLender, 'owner', 'Docket address "' + docket + '" is in a building owned by ' + where + '; of the defendant\'s ' + parcels.size + ' Philadelphia properties, ' + titleCase(byLender.location) + ' has a mortgage recorded to the plaintiff');
      c.opaNotProperty = '';
      continue;
    }
    clearOpaFacts(c, 'Docket address "' + docket + '" is in a building owned by ' + where + ' (' + titleCase(c.opa ? c.opa.category : category) + '), not the defendant' + (parcels.size > 1 ? '; they own ' + parcels.size + ' Philadelphia properties' : '') + '. Enter the property address.');
  }
}

// Fills property facts from OPA for cards that have an address and were not checked yet,
// and tries the fallback matching once for cards the exact address missed.
async function enrichWithOpa(cases, { force = false } = {}) {
  const todo = cases.filter(c => c.propertyAddress && (force || !c.opaChecked));
  let matched = 0;
  if (todo.length) {
    const found = await lookupOpa(todo.map(c => c.propertyAddress));
    for (const c of todo) {
      const opa = found[normalizeStreet(c.propertyAddress)];
      c.opaChecked = true;
      c.opaNotProperty = ''; c.opaBuilding = 0;
      if (!opa) { c.opa = null; c.opaMatch = null; c.opaMatchNote = ''; c.opaLoose = 0; continue; }
      matched++;
      opaFacts(c, opa, 'exact', '');
    }
  }
  // Matched to an apartment, office or someone else's building: find the real house.
  const bldg = cases.filter(c => c.courtStatus !== 'CLOSED' && c.opa && c.opaMatch !== 'owner' && (force || (c.opaBuilding || 0) < BUILDING_VERSION));
  if (bldg.length) await buildingCheck(bldg);
  for (const c of bldg) c.opaBuilding = BUILDING_VERSION;
  const open = c => c.courtStatus !== 'CLOSED' && !c.opa && !c.opaNotProperty && (force || (c.opaLoose || 0) < LOOSE_VERSION);
  const missed = cases.filter(c => open(c) && c.propertyAddress && c.opaChecked);
  const away = cases.filter(c => open(c) && !c.propertyAddress && c.docketAddress && !/PHILADELPHIA/i.test(c.docketAddress));
  if (missed.length) await looseLookup(missed);
  if (missed.some(c => !c.opa)) await misspelledLookup(missed.filter(c => !c.opa));
  if (missed.some(c => !c.opa)) await ownedOnStreetLookup(missed.filter(c => !c.opa));
  if (away.length) await ownerLookup(away);
  let loose = 0;
  for (const c of missed.concat(away)) { c.opaLoose = LOOSE_VERSION; if (c.opa) loose++; }
  return { checked: todo.length, matched: matched + loose, loose, tried: missed.length + away.length + bldg.length };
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
  // With the open-mortgage lookup (scrapers/philly-mortgages.js) the other open mortgages count too.
  const m = p.mortgages;
  const equity = m && m.equity != null && !m.equityPartial ? m.equity
    : c.opa && c.opa.marketValue && p.complaintAmount ? c.opa.marketValue - p.complaintAmount - ((m && m.otherOpenTotal) || 0) : null;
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

module.exports = { carto, sqlQuote, OPA_FIELDS, normalizeStreet, lookupOpa, buildCase, enrichWithOpa, phillyUrgency, phillyScoreAdjust, finishPhillyScore, withSheriffListing, ownerMatches, coordsLookup, namesMatch };
