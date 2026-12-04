// Camden County Lis Pendens Enrichment
// Resolves block/lot numbers to street addresses via NJ MOD-IV ArcGIS REST API
// Also parses raw Camden County Clerk CSV into structured case data

const https = require('https');
const fs = require('fs').promises;
const { shouldSkipCourtSearchName } = require('./search-skip-rules');

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// ============================================================
// NJ Municipality Code Mapping (Camden County = 04xx)
// Source: https://www.nj.gov/treasury/taxation/pdf/lpt/cntycode.pdf
// ============================================================
const TOWN_TO_MUN_CODE = {
  'AUDUBON': '0401',
  'AUDUBON PARK': '0402',
  'BARRINGTON': '0403',
  'BELLMAWR': '0404',
  'BERLIN BOROUGH': '0405',
  'BERLIN BORO': '0405',
  'BERLIN TWP': '0406',
  'BROOKLAWN': '0407',
  'CAMDEN': '0408',
  'CAMDEN CITY': '0408',
  'CHERRY HILL': '0409',
  'CHESILHURST': '0410',
  'CLEMENTON': '0411',
  'COLLINGSWOOD': '0412',
  'GIBBSBORO': '0413',
  'GLOUCESTER CITY': '0414',
  'GLOUCESTER TWP': '0415',
  'HADDON TWP': '0416',
  'HADDONFIELD': '0417',
  'HADDON HEIGHTS': '0418',
  'HI NELLA': '0419',
  'LAUREL SPRINGS': '0420',
  'LAWNSIDE': '0421',
  'LINDENWOLD': '0422',
  'MAGNOLIA': '0423',
  'MERCHANTVILLE': '0424',
  'MOUNT EPHRAIM': '0425',
  'MT EPHRAIM': '0425',
  'OAKLYN': '0426',
  'PENNSAUKEN': '0427',
  'PINE HILL': '0428',
  'RUNNEMEDE': '0430',
  'SOMERDALE': '0431',
  'STRATFORD': '0432',
  'TAVISTOCK': '0433',
  'VOORHEES': '0434',
  'VOORHEES TWP': '0434',
  'WATERFORD': '0435',
  'WATERFORD TWP': '0435',
  'WINSLOW TWP': '0436',
  'WINSLOW': '0436',
  'WOODLYNNE': '0437',
};

const ARCGIS_URL = 'https://maps.nj.gov/arcgis/rest/services/Framework/Cadastral/MapServer/0/query';
const OUT_FIELDS = [
  'PCLBLOCK', 'PCLLOT', 'PCLQCODE', 'PCL_MUN', 'MUN_NAME', 'COUNTY',
  'PROP_LOC', 'PROP_CLASS', 'BLDG_DESC',
  // Owner's mailing address - used to recover the USPS place name. See
  // uspsPlaceForParcel() and uspsZipForParcel().
  'ST_ADDRESS', 'CITY_STATE', 'ZIP_CODE',
  'LAND_VAL', 'IMPRVT_VAL', 'NET_VALUE',
  'SALE_PRICE', 'DEED_DATE', 'DEED_BOOK', 'DEED_PAGE',
  'YR_CONSTR', 'ADD_LOTS1', 'CALC_ACRE', 'DWELL'
].join(',');

// ============================================================
// Plaintiff classification
// ============================================================
const TAX_LIEN_KEYWORDS = [
  'FIG ', 'FIG-', 'PRO CAP', 'PROCAP', 'ACTLIEN', 'TLCF', 'MTAG',
  'US BANK CUST', 'CUST.*TLCF', 'TAX LIEN', 'LIEN HOLDER',
  'FUND.*LLC', 'CAPITAL.*LLC', 'CERTES', 'TOWER',
  'INVESTORS.*LLC', 'HOLDINGS.*LLC'
];

const GOVERNMENT_KEYWORDS = [
  'COUNTY OF', 'STATE OF', 'CITY OF', 'TOWNSHIP OF', 'BOROUGH OF',
  'MUNICIPAL', 'HOUSING AUTHORITY', 'REDEVELOPMENT'
];

function classifyCourtCaseType(caseType) {
  const upper = String(caseType || '').toUpperCase().trim();
  if (!upper) return '';
  if (upper.includes('TAX FORECLOSURE')) return 'TAX_LIEN';
  if (upper.includes('RESIDENTIAL MORTGAGE FORECLOSURE')) return 'MORTGAGE';
  if (upper.includes('COMMERCIAL MORTGAGE FORECLOSURE')) return 'MORTGAGE';
  return '';
}

function classifyPlaintiff(name) {
  if (!name) return 'UNKNOWN';
  const upper = name.toUpperCase();
  for (const kw of TAX_LIEN_KEYWORDS) {
    if (kw.includes('.*')) {
      if (new RegExp(kw, 'i').test(upper)) return 'TAX_LIEN';
    } else if (upper.includes(kw)) return 'TAX_LIEN';
  }
  for (const kw of GOVERNMENT_KEYWORDS) {
    if (upper.includes(kw)) return 'GOVERNMENT';
  }
  return 'MORTGAGE';
}

function resolveCaseCategory(caseData) {
  const byCaseType = classifyCourtCaseType(caseData && caseData.courtCaseType);
  if (byCaseType) return byCaseType;
  return classifyPlaintiff(caseData && caseData.primaryPlaintiff);
}

function classifyDefendant(name) {
  if (!name) return 'UNKNOWN';
  const upper = name.toUpperCase();
  const entityKeywords = ['LLC', 'INC', 'CORP', 'L.P.', 'TRUST', 'ESTATE OF', 'BANK', 'ASSOCIATION', 'AUTHORITY', 'COUNTY OF', 'STATE OF', 'CITY OF', 'TOWNSHIP', 'BOROUGH', 'UNITED STATES'];
  for (const kw of entityKeywords) {
    if (upper.includes(kw)) return 'ENTITY';
  }
  return 'INDIVIDUAL';
}

function uniqueNames(names) {
  return Array.from(new Set((names || []).map(name => (name || '').trim()).filter(Boolean)));
}

function normalizeTownName(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/\./g, ' ')
    .replace(/\bMT\b/g, 'MT')
    .trim()
    .replace(/\s+/g, ' ');
}

// ============================================================
// Locality / mailing-address aliases
// ------------------------------------------------------------
// The County Clerk "Town" column is not always the legal municipality - it is
// often the USPS place name on the deed (SICKLERVILLE, ATCO, WEST BERLIN...),
// and neighbouring towns get mislabelled outright. Each alias maps to an
// ORDERED list of municipality codes used to rank parcel matches.
// ============================================================
// TRUSTED. These are USPS place names with no municipality of their own, so
// the label stakes no claim that resolving them could contradict - "ATCO" can
// only mean Waterford or Winslow Twp. A match here fills the address.
const LOCALITY_TO_MUN_CODES = {
  // Gloucester Twp mailing names
  'GLENDORA': ['0415'],
  'BLACKWOOD': ['0415'],
  'ERIAL': ['0415'],
  'GRENLOCH': ['0415'],
  'ALBION': ['0415'],
  // Winslow Twp mailing names
  'SICKLERVILLE': ['0436', '0415'],
  'CEDAR BROOK': ['0436'],
  'BLUE ANCHOR': ['0436'],
  'BRADDOCK': ['0436'],
  // Waterford Twp mailing names
  'ATCO': ['0435', '0436'],
  'WATERFORD WORKS': ['0435', '0436'],
  'TANSBORO': ['0435'],
  // Haddon Twp / Berlin Twp mailing names
  'WESTMONT': ['0416'],
  'WEST BERLIN': ['0406'],
  // Pine Valley (0429) was absorbed by Pine Hill in 2022; parcels still 0429
  'PINE VALLEY': ['0429', '0428'],
  'HI-NELLA': ['0419'],
};

// NOT TRUSTED. Neighbouring municipalities a label sometimes turns out to
// belong to. The label names a real town, so resolving it elsewhere means the
// Clerk mislabelled the row - reported as needs-review with a suggestion
// rather than filled in, the same as any other out-of-town match.
const NEARBY_MUN_CODES = {
  'BERLIN': ['0405', '0406', '0436', '0435'],
  'BERLIN BOROUGH': ['0406', '0436', '0435'],
  'BERLIN BORO': ['0406', '0436', '0435'],
  'BERLIN TWP': ['0405', '0436', '0435'],
  'WEST BERLIN': ['0405', '0436'],
  'ERIAL': ['0436'],
  'BLUE ANCHOR': ['0435'],
  'TANSBORO': ['0406'],
  'CLEMENTON': ['0415', '0428', '0422'],
  'LAUREL SPRINGS': ['0415', '0422', '0431'],
  'HADDONFIELD': ['0416', '0403', '0409'],
  'HADDON TWP': ['0417'],
  // A bare "GLOUCESTER" could be the City or the Township - never assume
  'GLOUCESTER': ['0414', '0415'],
};

// ============================================================
// USPS place names (the "subtown")
// ------------------------------------------------------------
// A township label tells a seller nothing: nobody who lives at 48 Lamp Post
// Lane calls it "Gloucester Twp" - the mail, Google and Zillow all say
// BLACKWOOD. Several Camden townships contain a handful of these places
// (Gloucester Twp alone covers Blackwood, Glendora, Erial, Grenloch and
// Blenheim), and the Clerk's Town column only sometimes names one.
//
// MOD-IV carries the OWNER's mailing address in ST_ADDRESS / CITY_STATE. When
// the owner mails to the property itself, CITY_STATE is by definition the USPS
// place name for that parcel. About half of Camden's residential parcels
// qualify; the rest are absentee or bank-owned, where CITY_STATE is the
// servicer's city and tells us nothing, so those keep the township label.
// Measured share of parcels that gain a subtown this way: Winslow Twp 85%,
// Gloucester Twp 68%, Waterford Twp 66%, Berlin Twp 52%, Haddon Twp 34%,
// Cherry Hill 0% (it is its own USPS place - nothing to improve).
//
// CITY_STATE is free text, so only recognised Camden-area place names are
// accepted - the raw column also holds street names ("CLEMENTON RD"),
// fused states ("BLACKWOODNJ") and typos. The list below is every name that
// actually occurs on 100+ owner-occupied Camden parcels, plus the smaller
// localities already known to LOCALITY_TO_MUN_CODES.
// ============================================================
const CAMDEN_PLACE_NAMES = new Set([
  'ALBION', 'ATCO', 'AUDUBON', 'AUDUBON PARK', 'BARRINGTON', 'BELLMAWR',
  'BERLIN', 'BLACKWOOD', 'BLENHEIM', 'BLUE ANCHOR', 'BRADDOCK', 'BROOKLAWN',
  'CAMDEN', 'CEDAR BROOK', 'CHERRY HILL', 'CHESILHURST', 'CLEMENTON',
  'COLLINGSWOOD', 'ERIAL', 'GIBBSBORO', 'GLENDORA', 'GLOUCESTER CITY',
  'GRENLOCH', 'HADDON HEIGHTS', 'HADDONFIELD', 'HAMMONTON', 'HI-NELLA',
  'HILLTOP', 'LAUREL SPRINGS', 'LAWNSIDE', 'LINDENWOLD', 'MAGNOLIA',
  'MERCHANTVILLE', 'MT EPHRAIM', 'OAKLYN', 'PENNSAUKEN', 'PINE HILL',
  'PINE VALLEY', 'RUNNEMEDE', 'SICKLERVILLE', 'SOMERDALE', 'STRATFORD',
  'TANSBORO', 'TAVISTOCK', 'VOORHEES', 'WATERFORD', 'WATERFORD WORKS',
  'WEST BERLIN', 'WEST COLLINGSWOOD', 'WEST COLLINGSWOOD HEIGHTS', 'WESTMONT',
  'WOODLYNNE',
]);

// Spellings MOD-IV actually uses, mapped onto the canonical name above.
const PLACE_NAME_ALIASES = {
  'MOUNT EPHRAIM': 'MT EPHRAIM',
  'HI NELLA': 'HI-NELLA',
  'RUNNEMDE': 'RUNNEMEDE',
  'W COLLINGSWOOD': 'WEST COLLINGSWOOD',
  'W BERLIN': 'WEST BERLIN',
  // West Collingswood Heights is abbreviated a dozen different ways
  'W COLLS HGTS': 'WEST COLLINGSWOOD HEIGHTS',
  'W COLLSWD HGTS': 'WEST COLLINGSWOOD HEIGHTS',
  'W COLLSWD HTS': 'WEST COLLINGSWOOD HEIGHTS',
  'W COLLINGSWD HGTS': 'WEST COLLINGSWOOD HEIGHTS',
  'W COLLINGSWD HTS': 'WEST COLLINGSWOOD HEIGHTS',
  'W COLLINGSWOOD HTS': 'WEST COLLINGSWOOD HEIGHTS',
  'W COLLINGSWOOD HEIGHTS': 'WEST COLLINGSWOOD HEIGHTS',
};

// Same street address, ignoring punctuation, spacing, and the O/0 and I/1
// swaps MOD-IV keys into street names ("48 LAMP P0ST LANE" is stored against a
// mailing address of "48 LAMP POST LANE"). Folding both sides cannot mistake
// two different addresses for each other - they would have to differ by
// nothing but those substitutions.
// Street-type and direction words spelled out in one record and abbreviated in
// the other ("38 SAN DIEGO DRIVE" on the parcel, "38 SAN DIEGO DR" on the owner's
// mailing address) are the same street.
const STREET_WORD_ABBREV = {
  AVENUE: 'AVE', AV: 'AVE', STREET: 'ST', ROAD: 'RD', DRIVE: 'DR', LANE: 'LN',
  COURT: 'CT', PLACE: 'PL', BOULEVARD: 'BLVD', TERRACE: 'TER', TERR: 'TER',
  CIRCLE: 'CIR', PARKWAY: 'PKWY', HIGHWAY: 'HWY', SQUARE: 'SQ', TRAIL: 'TRL',
  ALLEY: 'ALY', TURNPIKE: 'TPKE', EXTENSION: 'EXT', CROSSING: 'XING',
  NORTH: 'N', SOUTH: 'S', EAST: 'E', WEST: 'W', MOUNT: 'MT',
};

function sameStreetAddress(a, b) {
  // Only digits sitting inside a word are folded - a digit flanked by letters
  // is a typo, a digit standing on its own is the house number.
  const norm = (v) => String(v || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .replace(/([A-Z])0/g, '$1O').replace(/0([A-Z])/g, 'O$1')
    .replace(/([A-Z])1/g, '$1I').replace(/1([A-Z])/g, 'I$1')
    .trim()
    .split(' ')
    .map(word => STREET_WORD_ABBREV[word] || word)
    .join(' ');
  const left = norm(a);
  return !!left && left === norm(b);
}

// The property's ZIP, from the owner's mailing ZIP when the owner gets mail at
// the property itself; '' otherwise. NJ ZIPs start 07 or 08.
function uspsZipForParcel(attrs) {
  if (!attrs || !sameStreetAddress(attrs.ST_ADDRESS, attrs.PROP_LOC)) return '';
  const zip = String(attrs.ZIP_CODE || '').trim().slice(0, 5);
  return /^0[78]\d{3}$/.test(zip) ? zip : '';
}

// Bumped when the place-name / ZIP logic changes. A case answered by older
// logic is updated whenever it is looked up again for another reason.
// 2: street-type words matched ("DRIVE" = "DR"), and uspsZip added.
const USPS_LOOKUP_VERSION = 2;

// '' is a real answer for both - the mailing address could not vouch for one -
// so they are always written, and the version records which logic answered.
function setUspsFields(c, result) {
  c.uspsTown = result.uspsTown || '';
  c.uspsZip = result.uspsZip || '';
  c.uspsVersion = USPS_LOOKUP_VERSION;
}

// The USPS place name for a parcel, or '' when the mailing address cannot
// vouch for one.
function uspsPlaceForParcel(attrs, county) {
  if (!attrs) return '';
  const profile = countyProfile(county);
  // An owner mailing somewhere other than the property tells us their city,
  // not the property's.
  if (!sameStreetAddress(attrs.ST_ADDRESS, attrs.PROP_LOC)) return '';

  const base = String(attrs.CITY_STATE || '')
    .toUpperCase()
    .replace(/[.,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s+(N J|NJ|NEW JERSEY)$/, '')
    .trim();

  // Second candidate covers a state fused onto the city ("BLACKWOODNJ").
  for (const candidate of [base, base.replace(/NJ$/, '').trim()]) {
    if (!candidate) continue;
    const canonical = profile.placeAliases[candidate] || candidate;
    if (profile.placeNames.has(canonical)) return canonical;
  }
  return '';
}

// Scope county-wide lookups by municipality-code prefix, NOT by COUNTY.
// MOD-IV leaves COUNTY null on incomplete records - the same ones that have a
// null PROP_LOC - so COUNTY='CAMDEN' silently drops them and lets a
// neighbouring town's parcel win instead. Camden County is 04xx.
const CAMDEN_MUN_FILTER = "PCL_MUN LIKE '04%'";

// ============================================================
// Burlington County (03xx)
// ------------------------------------------------------------
// The Burlington Clerk's "Town Name" column is always the legal municipality
// ("MOUNT LAUREL TWP"), so there are no locality aliases to resolve. Codes
// checked against PCL_MUN / MUN_NAME in the NJ parcel layer.
// ============================================================
const BURLINGTON_TOWN_TO_MUN_CODE = {};
[
  ['0301', 'BASS RIVER TWP'], ['0302', 'BEVERLY CITY'], ['0303', 'BORDENTOWN CITY'],
  ['0304', 'BORDENTOWN TWP'], ['0305', 'BURLINGTON CITY'], ['0306', 'BURLINGTON TWP'],
  ['0307', 'CHESTERFIELD TWP'], ['0308', 'CINNAMINSON TWP'], ['0309', 'DELANCO TWP'],
  ['0310', 'DELRAN TWP'], ['0311', 'EASTAMPTON TWP'], ['0312', 'EDGEWATER PARK TWP'],
  ['0313', 'EVESHAM TWP'], ['0314', 'FIELDSBORO BORO'], ['0315', 'FLORENCE TWP'],
  ['0316', 'HAINESPORT TWP'], ['0317', 'LUMBERTON TWP'], ['0318', 'MANSFIELD TWP'],
  ['0319', 'MAPLE SHADE TWP'], ['0320', 'MEDFORD TWP'], ['0321', 'MEDFORD LAKES BORO'],
  ['0322', 'MOORESTOWN TWP'], ['0323', 'MT HOLLY TWP'], ['0324', 'MT LAUREL TWP'],
  ['0325', 'NEW HANOVER TWP'], ['0326', 'NORTH HANOVER TWP'], ['0327', 'PALMYRA BORO'],
  ['0328', 'PEMBERTON BORO'], ['0329', 'PEMBERTON TWP'], ['0330', 'RIVERSIDE TWP'],
  ['0331', 'RIVERTON BORO'], ['0332', 'SHAMONG TWP'], ['0333', 'SOUTHAMPTON TWP'],
  ['0334', 'SPRINGFIELD TWP'], ['0335', 'TABERNACLE TWP'], ['0336', 'WASHINGTON TWP'],
  ['0337', 'WESTAMPTON TWP'], ['0338', 'WILLINGBORO TWP'], ['0339', 'WOODLAND TWP'],
  ['0340', 'WRIGHTSTOWN BORO'],
].forEach(([code, name]) => {
  BURLINGTON_TOWN_TO_MUN_CODE[name] = code;
  // A bare name ("WILLINGBORO") is unambiguous unless a City and a Twp share it.
  const bare = name.replace(/\s+(TWP|BORO|CITY)$/, '');
  if (!['BORDENTOWN', 'BURLINGTON', 'PEMBERTON'].includes(bare)) BURLINGTON_TOWN_TO_MUN_CODE[bare] = code;
});
BURLINGTON_TOWN_TO_MUN_CODE['NO HANOVER TWP'] = '0326';

// USPS place names inside Burlington municipalities (Browns Mills is in
// Pemberton Twp, Marlton in Evesham...). Only used when the owner mails to the
// property itself, see uspsPlaceForParcel().
const BURLINGTON_PLACE_NAMES = new Set([
  'BASS RIVER', 'BEVERLY', 'BORDENTOWN', 'BROWNS MILLS', 'BURLINGTON', 'CHATSWORTH',
  'CHESTERFIELD', 'CINNAMINSON', 'COLUMBUS', 'COOKSTOWN', 'CROSSWICKS', 'DELANCO',
  'DELRAN', 'EASTAMPTON', 'EDGEWATER PARK', 'FIELDSBORO', 'FLORENCE', 'HAINESPORT',
  'INDIAN MILLS', 'JOBSTOWN', 'JULIUSTOWN', 'LUMBERTON', 'MAPLE SHADE', 'MARLTON',
  'MEDFORD', 'MEDFORD LAKES', 'MOORESTOWN', 'MT HOLLY', 'MT LAUREL', 'NEW EGYPT',
  'NEW GRETNA', 'PALMYRA', 'PEMBERTON', 'RIVERSIDE', 'RIVERTON', 'ROEBLING',
  'SHAMONG', 'SOUTHAMPTON', 'TABERNACLE', 'VINCENTOWN', 'WESTAMPTON', 'WILLINGBORO',
  'WRIGHTSTOWN',
]);
const BURLINGTON_PLACE_ALIASES = { 'MOUNT HOLLY': 'MT HOLLY', 'MOUNT LAUREL': 'MT LAUREL' };

// Everything county-specific about a parcel lookup. Cases carry `county`, so
// shared code (coords, enrichment) picks the profile off the case itself.
const COUNTY_PROFILES = {
  camden: {
    label: 'Camden',
    townToMun: TOWN_TO_MUN_CODE,
    localities: LOCALITY_TO_MUN_CODES,
    nearby: NEARBY_MUN_CODES,
    placeNames: CAMDEN_PLACE_NAMES,
    placeAliases: PLACE_NAME_ALIASES,
    munFilter: CAMDEN_MUN_FILTER,
  },
  burlington: {
    label: 'Burlington',
    townToMun: BURLINGTON_TOWN_TO_MUN_CODE,
    localities: {},
    nearby: {},
    placeNames: BURLINGTON_PLACE_NAMES,
    placeAliases: BURLINGTON_PLACE_ALIASES,
    munFilter: "PCL_MUN LIKE '03%'",
  },
};

function countyProfile(county) {
  return COUNTY_PROFILES[String(county || 'camden').trim().toLowerCase()] || COUNTY_PROFILES.camden;
}

// Ordered spellings to look up for a raw town string, most specific first, so
// "BERLIN TWP" resolves to 0406 before the bare-"BERLIN" fallbacks apply.
function townNameVariants(raw) {
  const base = normalizeTownName(raw).replace(/[^A-Z0-9\- ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!base) return [];

  const expanded = base
    .replace(/\bTOWNSHIP\b/g, 'TWP')
    .replace(/\bBOROUGH\b/g, 'BORO')
    .replace(/\bMOUNT\b/g, 'MT');
  // NB: "COUNTY" is deliberately not stripped - a "CAMDEN COUNTY" label is a
  // county-wide placeholder, not the City of Camden.
  const stripped = expanded.replace(/\b(TWP|BORO|CITY|TOWN)\b/g, '');

  const variants = [];
  for (const v of [base, expanded, expanded.replace(/-/g, ' '), stripped, stripped.replace(/-/g, ' ')]) {
    const clean = v.replace(/\s+/g, ' ').trim();
    if (clean && !variants.includes(clean)) variants.push(clean);
  }
  return variants;
}

// Splits a town label into municipalities we will fill an address from
// (trusted) and ones that only earn a suggestion (nearby).
//
// The most specific spelling that matches decides the trusted set: a real
// municipality name contributes exactly itself, while a pure locality
// contributes all of its readings. Everything reachable from a looser spelling
// lands in nearby - so "BERLIN TWP" trusts 0406 alone, and Berlin Boro becomes
// a suggestion rather than a silent substitution.
function resolveMunCodes(rawTown, county) {
  const profile = countyProfile(county);
  const trusted = [], nearby = [];
  const push = (list, code) => {
    if (code && !trusted.includes(code) && !nearby.includes(code)) list.push(code);
  };
  let trustedSettled = false;

  for (const variant of townNameVariants(rawTown)) {
    const municipality = profile.townToMun[variant];
    const locality = profile.localities[variant];

    if (!trustedSettled && municipality) {
      push(trusted, municipality);
      trustedSettled = true;
    } else if (!trustedSettled && locality) {
      for (const code of locality) push(trusted, code);
      trustedSettled = true;
    } else {
      push(nearby, municipality);
      for (const code of locality || []) push(nearby, code);
    }
    for (const code of profile.nearby[variant] || []) push(nearby, code);
  }
  return { trusted, nearby };
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function gradeFromScore(score) {
  if (score >= 80) return 'A';
  if (score >= 65) return 'B';
  if (score >= 50) return 'C';
  if (score >= 35) return 'D';
  return 'F';
}

function labelFromGrade(grade) {
  if (grade === 'A') return 'Very High';
  if (grade === 'B') return 'High';
  if (grade === 'C') return 'Moderate';
  if (grade === 'D') return 'Low';
  return 'Very Low';
}

function buildUrgencySignal(signals) {
  const reasons = [];
  let level = 'NONE';
  const caseCategory = String(signals.caseCategory || '').toUpperCase();
  if (signals.isClosedCase) {
    return {
      level: 'NONE',
      reasons: [],
      buyerWarning: ''
    };
  }
  const hasLateTaxLienSignal = !!(signals.hasFinalJudgment);

  if (caseCategory === 'TAX_LIEN' && hasLateTaxLienSignal) {
    level = 'NONE';
  } else if (caseCategory === 'TAX_LIEN' && signals.hasRedemptionOrder) {
    level = 'MEDIUM';
    reasons.push('Redemption amount set -- owner has a deadline to pay or lose the property');
  } else if (caseCategory === 'TAX_LIEN' && signals.defaultSignals) {
    level = 'MEDIUM';
    reasons.push('Default stage -- owner disengaged, no hard deadline yet');
  } else if (caseCategory === 'TAX_LIEN') {
    level = 'NONE';
  } else if (signals.hasWritReturn) {
    level = 'NONE';
    // Writ Return = sale has already run or been attempted -- no longer actionable
  } else if (signals.hasWritIssued) {
    level = 'HIGH';
    reasons.push('Writ issued');
  } else if (signals.saleStaySignals) {
    level = 'HIGH';
    reasons.push('Sheriff sale activity or postponement');
  } else if (caseCategory !== 'TAX_LIEN' && signals.hasFinalJudgment) {
    level = 'MEDIUM';
    reasons.push('Final judgment entered');
  } else if (caseCategory !== 'TAX_LIEN' && signals.hasMfjFiled) {
    level = 'MEDIUM';
    reasons.push('Motion for final judgment filed');
  }

  return {
    level,
    reasons,
    buyerWarning: level === 'NONE'
      ? ''
      : level === 'HIGH'
        ? 'High urgency: compressed buyer timeline'
        : 'Moderate urgency: watch buyer timeline'
  };
}

function scoreCamdenCase(caseData) {
  const c = caseData || {};
  const resolvedPlaintiffType = resolveCaseCategory(c);
  const status = (c.status || '').toUpperCase();
  const courtStatus = (c.courtStatus || '').toUpperCase();
  const caseType = (c.courtCaseType || '').toUpperCase();
  const disposition = (c.courtDisposition || '').toUpperCase();
  const actionList = Array.isArray(c.courtCaseActions) ? c.courtCaseActions : [];
  const actionText = (
    c.courtCaseActionsText ||
    actionList.map(a => (a && a.docketText) ? a.docketText : '').join(' | ')
  ).toUpperCase();
  const latestActionText = (c.courtLatestActionText || '').toUpperCase();
  const contextText = [status, courtStatus, caseType, disposition, actionText, latestActionText].join(' | ');
  const factors = [];
  const has = (s) => contextText.includes(s);
  const hasAny = (arr) => arr.some(has);
  const hasAll = (arr) => arr.every(has);
  const isClosedCase = courtStatus === 'CLOSED' || courtStatus === 'STAY';

  const defaultSignals = hasAny(['DEFAULT', 'DEFAULTED', 'REQUEST FOR DEFAULT']);
  const settlementSignals = hasAny(['STIPULATION OF SETTLEMENT', 'STIPULATION OF DISMISSAL', 'SETTLEMENT']);
  const bankruptcySignals = hasAny(['BANKRUPTCY', 'AUTOMATIC STAY', 'CHAPTER 7', 'CHAPTER 13']);
  const saleStaySignals = hasAny(['MOTION TO STAY OF SHERIFF SALE', 'STAY OF SHERIFF SALE', 'POSTPONEMENT LETTER', 'SHERIFF SALE']);
  const contestedWithCounterclaim = hasAny(['CONTESTED ANSWER W/ COUNTERCLAIM', 'CONTESTED ANSWER WITH COUNTERCLAIM']);
  const contestedAnswerOnly = hasAny(['CONTESTED ANSWER']) && !contestedWithCounterclaim;
  const trialSignals = hasAny(['TRIAL SCHEDULED', 'TRIAL DATE', 'TRIAL']);

  // A) Stage & Time Pressure (0-35): highest that applies
  // Note: saleStaySignals no longer tops the chart — a stay means the sale was postponed,
  // not imminent, and the owner is actively fighting (already penalized in section C).
  const hasWritReturn = hasAny(['WRIT RETURN']);
  const hasWritIssued = hasAny(['WRIT OF EXECUTION', 'FORECLOSURE WRIT NOTICE', 'ALIAS WRIT']);
  const hasFinalJudgment = hasAny(['UNCONTESTED ORDER FOR FINAL JUDGMENT', 'ORDER FOR FINAL JUDGMENT', 'FINAL JUDGMENT']);
  const hasMfjFiled = hasAny(['MOTION FOR FINAL JUDGMENT']);
  const redemptionOrder = hasAny(['MOTION FIXING AMOUNT', 'ORDER FIXING AMOUNT', 'REDEMPTION']);
  const urgencySignal = buildUrgencySignal({
    caseCategory: resolvedPlaintiffType,
    isClosedCase,
    defaultSignals,
    hasWritReturn,
    hasWritIssued,
    hasFinalJudgment,
    hasMfjFiled,
    hasRedemptionOrder: redemptionOrder,
    saleStaySignals
  });
  let stageA = 2;
  if (hasWritReturn && resolvedPlaintiffType !== 'TAX_LIEN') stageA = 0;
  else if (hasWritReturn) stageA = 35;
  else if (hasWritIssued || saleStaySignals) stageA = 25;
  else if (hasFinalJudgment) stageA = 20;
  else if (hasMfjFiled) stageA = 12;
  else if (defaultSignals) stageA = 6;
  stageA = clamp(stageA, 0, 35);
  factors.push({ text: 'A Stage & Time Pressure', impact: stageA });

  // B) Distress Signals (0-25): additive, capped
  let distressB = 0;
  if (defaultSignals) distressB += 8;
  if (hasAny(['ADDITIONAL SUMS'])) distressB += 6;
  if (hasAny(['ALIAS WRIT'])) distressB += 6;
  if (hasAny(['FORECLOSURE JUDGMENT NOTICE', 'FORECLOSURE WRIT NOTICE'])) distressB += 5;
  if (hasAny(['CERTIFICATION REGARDING 14-DAY NOTICE', '14-DAY NOTICE'])) distressB += 4;
  distressB = clamp(distressB, 0, 25);
  factors.push({ text: 'B Distress Signals', impact: distressB });

  // C) Resistance / Defense (-30..0): subtractive section
  let resistanceC = 0;
  if (contestedWithCounterclaim) resistanceC -= 25;
  else if (contestedAnswerOnly) resistanceC -= 18;
  if (trialSignals) resistanceC -= 12;
  if (hasAny(['NOTICE OF APPEARANCE'])) resistanceC -= 10;
  if (saleStaySignals) resistanceC -= 10;
  if (hasAny(['OBJECTION', 'REPLY BRIEF', 'OPPOSITION'])) resistanceC -= 6;
  resistanceC = clamp(resistanceC, -30, 0);
  factors.push({ text: 'C Resistance / Defense', impact: resistanceC });

  // D) Title/Probate/Friction (-25..0): subtractive section
  let frictionD = 0;
  const heirsOrGal = hasAny(['GUARDIAN AD LITEM', 'HEIRS', 'DEVISEES', 'DECEASED', 'ESTATE', 'PERSONAL REPRESENTATIVE']);
  const substitutionOrLimitedRep = hasAny(['SUBSTITUTION OF ATTORNEY', 'LIMITED REPRESENTATION', 'DEFICIENCY NOTICE']);
  const diligentInquiry = hasAny(['CERTIFICATION OF DILIGENT INQUIRY', 'DILIGENT INQUIRY']);
  const reformOrCorrection = hasAny(['MOTION TO REFORM MORTGAGE', 'REFORM MORTGAGE', 'CORRECTING DEFENDANT NAME']);
  if (bankruptcySignals) frictionD -= 25;
  else if (heirsOrGal) frictionD -= 15;
  if (substitutionOrLimitedRep) frictionD -= 10;
  if (diligentInquiry) frictionD -= 6;
  if (reformOrCorrection) frictionD -= 5;
  frictionD = clamp(frictionD, -25, 0);
  factors.push({ text: 'D Title/Probate/Friction', impact: frictionD });

  // E) Exit / Resolution Signals (0-20): additive, capped
  let exitE = 0;
  const softWindow = hasAny(['POSTPONEMENT LETTER', 'SALE POSTPONEMENT', 'LIMITED REPRESENTATION']);
  if (settlementSignals) exitE += 20;
  if (softWindow) exitE += 10;
  if (hasAny(['MOTION WITHDRAWN', 'WITHDRAWN'])) exitE += 6;
  if (redemptionOrder) exitE = Math.max(exitE, 20);
  exitE = clamp(exitE, 0, 20);
  factors.push({ text: 'E Exit / Resolution', impact: exitE });

  // F) Time in Foreclosure (-5..+8): sweet spot is 12-30 months
  // Too fresh = owner still has hope/options; too old = situation is complex
  let timeF = 0;
  const daysOpen = c.daysSinceFiling || 0;
  if (daysOpen >= 365 && daysOpen < 900) timeF = 8;        // 1–2.5 years: sweet spot
  else if (daysOpen >= 900 && daysOpen < 1460) timeF = 4;  // 2.5–4 years: still solid
  else if (daysOpen > 0 && daysOpen < 180) timeF = -5;     // under 6 months: too fresh
  else if (daysOpen >= 1460) timeF = -3;                   // 4+ years: likely complicated
  // 6–12 months: neutral (0)
  timeF = clamp(timeF, -5, 8);
  if (timeF !== 0) factors.push({ text: 'F Time in Foreclosure', impact: timeF });

  // G) Plaintiff Type: early-stage tax liens are motivated sellers (small amounts owed, less sophisticated).
  // Late-stage tax liens are no-go — lien holder has effectively taken the property and wants a profit.
  let plaintiffG = 0;
  const pType = resolvedPlaintiffType.toUpperCase();
  if (pType === 'TAX_LIEN') {
    const isLateStageTaxLien = hasFinalJudgment || hasWritIssued || hasWritReturn;
    plaintiffG = isLateStageTaxLien ? -15 : 6;
  }
  if (plaintiffG !== 0) factors.push({ text: 'G Plaintiff Type (Tax Lien)', impact: plaintiffG });

  // H) Terminal Outcome (-40..0): mortgage cases with writ return are usually over.
  let terminalH = 0;
  if (hasWritReturn && pType !== 'TAX_LIEN') terminalH = -40;
  if (terminalH !== 0) factors.push({ text: 'H Terminal Outcome', impact: terminalH });

  // Small confidence guardrail
  let confidenceAdj = 0;
  if (actionList.length > 0) confidenceAdj += 2;
  if (c.courtDocketNumber) confidenceAdj += 1;
  if (courtStatus === 'NOT_FOUND' || courtStatus === 'ERROR') confidenceAdj -= 3;
  confidenceAdj = clamp(confidenceAdj, -5, 5);
  if (confidenceAdj !== 0) factors.push({ text: 'Confidence adjustment', impact: confidenceAdj });

  const rawScore = stageA + distressB + resistanceC + frictionD + exitE + timeF + plaintiffG + terminalH + confidenceAdj;
  const score = clamp(Math.round(rawScore), 0, 100);
  const grade = gradeFromScore(score);
  const summary = [
    `A:${stageA}`,
    `B:${distressB}`,
    `C:${resistanceC}`,
    `D:${frictionD}`,
    `E:${exitE}`,
    `F:${timeF}`,
    `G:${plaintiffG}`,
    `H:${terminalH}`,
    `Conf:${confidenceAdj}`
  ].join(' ');

  // Writ countdown: find the earliest writ issuance date from court actions
  const WRIT_ISSUED_SIGNALS = ['WRIT OF EXECUTION', 'FORECLOSURE WRIT NOTICE', 'ALIAS WRIT'];
  let writIssuedDate = null;
  let daysUntilSale = null;
  let daysUntilSaleEst = null;
  if (hasWritIssued && !hasWritReturn && actionList.length > 0) {
    const writAction = actionList.find(a =>
      a && a.docketText && WRIT_ISSUED_SIGNALS.some(s => a.docketText.toUpperCase().includes(s))
    );
    if (writAction && writAction.filedDate) {
      try {
        const parsed = new Date(writAction.filedDate);
        if (!isNaN(parsed)) {
          writIssuedDate = writAction.filedDate;
          const daysSinceWrit = Math.floor((Date.now() - parsed) / 86400000);
          daysUntilSale = Math.max(0, 150 - daysSinceWrit);
          daysUntilSaleEst = Math.max(0, 90 - daysSinceWrit);
        }
      } catch (e) { /* ignore parse errors */ }
    }
  }

  return {
    ...c,
    plaintiffType: resolvedPlaintiffType,
    sellerScore: score,
    sellerGrade: grade,
    sellerLikelihood: labelFromGrade(grade),
    urgencyLevel: urgencySignal.level,
    urgencyReasons: urgencySignal.reasons,
    buyerWarning: urgencySignal.buyerWarning,
    sellerFactors: factors,
    sellerScoreSummary: summary,
    writIssuedDate,
    daysUntilSale,
    daysUntilSaleEst,
    scoreComponents: {
      stageA,
      distressB,
      resistanceC,
      frictionD,
      exitE,
      timeF,
      plaintiffG,
      terminalH,
      confidenceAdj,
      urgencyLevel: urgencySignal.level
    }
  };
}

// ============================================================
// CSV Parsing - Camden County Clerk format
// ============================================================
function parseCSVLine(line) {
  const values = [];
  let current = '', inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQuotes && line[i + 1] === '"') { current += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (c === ',' && !inQuotes) { values.push(current.trim()); current = ''; }
    else current += c;
  }
  values.push(current.trim());
  return values;
}

function parseCamdenCSV(csvText, options = {}) {
  const countyLabel = options.county || 'Camden';
  const lines = csvText.split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) throw new Error('CSV appears empty');

  const header = parseCSVLine(lines[0]).map(h => h.toLowerCase().replace(/\s+/g, ''));
  
  console.log('CSV headers found:', header.join(', '));

  // Find column indices - Camden County Clerk CSV format
  // Actual headers: (blank), Party Code, Name, Cross Name, Date, Type, Book Type, Book, Page, Town, Lot, Block, Instr#, Status, Flag
  const col = {
    partyCode: header.findIndex(h => h.includes('partycode') || h === 'partycode'),
    name: header.findIndex(h => h === 'name'),
    crossName: header.findIndex(h => h.includes('crossname') || h === 'crossname'),
    date: header.findIndex(h => h === 'date'),
    type: header.findIndex(h => h === 'type'),
    bookType: header.findIndex(h => h.includes('booktype') || h === 'booktype'),
    book: header.findIndex(h => h === 'book'),
    page: header.findIndex(h => h === 'page'),
    town: header.findIndex(h => h === 'town'),
    lot: header.findIndex(h => h === 'lot'),
    block: header.findIndex(h => h === 'block'),
    instrNum: header.findIndex(h => h.includes('instr')),
    status: header.findIndex(h => h === 'status'),
    flag: header.findIndex(h => h === 'flag'),
    courtStatus: header.findIndex(h => h.includes('courtcasestatus')),
    courtDocket: header.findIndex(h => h.includes('docketnumber') || h.includes('docket')),
  };
  
  console.log('Column mapping:', JSON.stringify(col));

  // Group rows by instrument number
  const caseMap = new Map();
  const statusPriority = (s) => {
    const u = (s || '').toUpperCase().trim();
    if (u === 'OPEN' || u === 'CLOSED' || u === 'STAY') return 3;
    if (u === 'RECHECK') return 2;
    if (u) return 1;
    return 0;
  };

  for (let i = 1; i < lines.length; i++) {
    const v = parseCSVLine(lines[i]);
    const instrNum = col.instrNum >= 0 ? v[col.instrNum] : '';
    if (!instrNum) continue;

    if (!caseMap.has(instrNum)) {
      caseMap.set(instrNum, {
        instrumentNumber: instrNum,
        book: col.book >= 0 ? v[col.book] : '',
        page: col.page >= 0 ? v[col.page] : '',
        filingDate: col.date >= 0 ? v[col.date] : '',
        town: col.town >= 0 ? (v[col.town] || '').toUpperCase().trim() : '',
        block: col.block >= 0 ? (v[col.block] || '').trim() : '',
        lot: col.lot >= 0 ? (v[col.lot] || '').trim() : '',
        status: col.status >= 0 ? v[col.status] : '',
        docType: col.type >= 0 ? v[col.type] : '',
        courtStatus: col.courtStatus >= 0 ? (v[col.courtStatus] || '').trim() : '',
        courtDocket: col.courtDocket >= 0 ? (v[col.courtDocket] || '').trim() : '',
        plaintiffNames: [],
        defendantNames: [],
      });
    }

    const entry = caseMap.get(instrNum);
    const rowCourtStatus = col.courtStatus >= 0 ? (v[col.courtStatus] || '').trim() : '';
    const rowCourtDocket = col.courtDocket >= 0 ? (v[col.courtDocket] || '').trim() : '';

    // CSV contains one row per party; preserve best non-empty manual override across all rows for the same case.
    if (statusPriority(rowCourtStatus) > statusPriority(entry.courtStatus)) {
      entry.courtStatus = rowCourtStatus;
    }
    if (rowCourtDocket && !entry.courtDocket) {
      entry.courtDocket = rowCourtDocket;
    }

    const partyCode = col.partyCode >= 0 ? (v[col.partyCode] || '').toUpperCase().trim() : '';
    // The "Name" column has the full name for this party row
    const fullName = col.name >= 0 ? (v[col.name] || '').trim() : '';

    if (!fullName) continue;

    if (partyCode === 'D') {
      if (!entry.plaintiffNames.includes(fullName)) entry.plaintiffNames.push(fullName);
    } else if (partyCode === 'R') {
      if (!entry.defendantNames.includes(fullName)) entry.defendantNames.push(fullName);
    }
  }

  // Build structured cases
  const now = new Date();
  const cases = [];

  for (const [instrNum, raw] of caseMap) {
    // Separate individual defendants from entity co-defendants
    const personDefendants = [];
    const entityCoDefendants = [];
    for (const name of raw.defendantNames) {
      if (classifyDefendant(name) === 'ENTITY') entityCoDefendants.push(name);
      else personDefendants.push(name);
    }
    const personPlaintiffFallbacks = raw.plaintiffNames
      .filter(name => classifyDefendant(name) !== 'ENTITY')
      .filter(name => !shouldSkipCourtSearchName(name));
    const searchablePersonDefendants = personDefendants.filter(name => !shouldSkipCourtSearchName(name));
    const searchCandidates = [
      ...searchablePersonDefendants.map(name => ({ name, partyCode: 'R' })),
      ...personPlaintiffFallbacks.map(name => ({ name, partyCode: 'D' }))
    ];

    // Calculate days since filing
    let daysSinceFiling = 0;
    let filingDateISO = '';
    if (raw.filingDate) {
      const m = raw.filingDate.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
      if (m) {
        const filed = new Date(parseInt(m[3]), parseInt(m[1]) - 1, parseInt(m[2]));
        daysSinceFiling = Math.ceil((now - filed) / 86400000);
        filingDateISO = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
      }
    }

    const primaryPlaintiff = raw.plaintiffNames[0] || '';
    const primaryDefendant = personDefendants[0] || raw.defendantNames[0] || '';

    cases.push({
      instrumentNumber: instrNum,
      filingDate: raw.filingDate,
      filingDateISO,
      daysSinceFiling,
      town: raw.town,
      block: raw.block,
      lot: raw.lot,
      book: raw.book,
      page: raw.page,
      status: raw.status,
      plaintiffs: raw.plaintiffNames,
      primaryPlaintiff,
      plaintiffType: classifyPlaintiff(primaryPlaintiff),
      defendants: personDefendants,
      primaryDefendant,
      defendantType: classifyDefendant(primaryDefendant),
      entityCoDefendants,
      allDefendants: raw.defendantNames,
      searchNames: uniqueNames([...searchablePersonDefendants, ...personPlaintiffFallbacks]),
      searchCandidates,
      county: countyLabel,
      state: 'NJ',
      courtStatus: raw.courtStatus || '',
      courtDocketNumber: raw.courtDocket || '',
      // Enrichment fields (filled later)
      propertyAddress: '',
      assessedValue: null,
      landValue: null,
      improvementValue: null,
      buildingDesc: '',
      yearConstructed: null,
      lastSalePrice: null,
      propertyClass: '',
      ownerOfRecord: '',
    });
  }

  const scoredCases = cases.map(scoreCamdenCase);

  // Sort by town then date
  scoredCases.sort((a, b) => {
    const townCmp = a.town.localeCompare(b.town);
    if (townCmp !== 0) return townCmp;
    return (a.daysSinceFiling || 0) - (b.daysSinceFiling || 0);
  });

  // Build summary
  const byPlaintiffType = {};
  const byDefendantType = {};
  const byTown = {};
  for (const c of scoredCases) {
    byPlaintiffType[c.plaintiffType] = (byPlaintiffType[c.plaintiffType] || 0) + 1;
    byDefendantType[c.defendantType] = (byDefendantType[c.defendantType] || 0) + 1;
    byTown[c.town] = (byTown[c.town] || 0) + 1;
  }

  return {
    source: options.source || 'Camden County Clerk - Lis Pendens Filed',
    processedAt: new Date().toISOString(),
    importMetadata: {
      hasCourtStatusColumn: col.courtStatus >= 0,
      hasCourtDocketColumn: col.courtDocket >= 0
    },
    totalCases: scoredCases.length,
    totalRows: lines.length - 1,
    summary: { byPlaintiffType, byDefendantType, byTown },
    cases: scoredCases
  };
}

// ============================================================
// Burlington County Clerk CSV
// ------------------------------------------------------------
// Headers: Type, Direct Party, Indirect Party, Instrument #, Recorded,
// Town Name, Block, Lot, Qualifier, Book, Page, Action
// One row per defendant (Direct Party = the owner, Indirect Party = the
// lender), often with exact duplicate rows. Rewritten into the Camden layout
// (Party Code R = defendant, D = plaintiff) so every downstream step is shared.
// ============================================================

// Government parties named only to cut off their liens (the United States, the
// State, a township, a housing agency). Never the owner, so they are dropped.
const GOVERNMENT_PARTY_PATTERNS = [
  /^UNITED STATES( OF AMERICA)?$/,
  /^UNITED STATES (OF AMERICA )?(DEPT|DEPARTMENT|INTERNAL|SECRETARY|SMALL BUSINESS)\b/,
  /\bINTERNAL REVENUE\b/,
  /\b(ST|STATE) OF\b/,                       // NEW JERSEY ST OF, STATE OF NEW JERSEY
  /^NEW JERSE?Y\b/,                          // NEW JERSEY HOUSING & MTG FIN AGENCY ...
  /\b(DIVISION|DEPT|DEPARTMENT|BUREAU) OF\b/,
  /\b(TWP|TOWNSHIP|BORO|BOROUGH|CITY|COUNTY) OF\b/,
  /\b(TWP|BORO|CITY)$/,                      // DELRAN TWP, PALMYRA BORO
  /\bTREASUR(ER|Y)\b/,
  /\b(MUNICIPAL|UTILITIES|SEWERAGE|SEWER|WATER) AUTH(ORITY)?\b/,
  /\bHOUSING (AUTH|AUTHORITY|REHABILITATION)\b/,
];

function isGovernmentParty(name) {
  const n = String(name || '').toUpperCase().replace(/\s+/g, ' ').trim();
  if (!n) return false;
  return GOVERNMENT_PARTY_PATTERNS.some(re => re.test(n));
}

function parseBurlingtonCSV(csvText) {
  const lines = String(csvText || '').replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) throw new Error('CSV appears empty');
  const header = parseCSVLine(lines[0]).map(h => h.toLowerCase().replace(/[^a-z]/g, ''));
  const idx = name => header.indexOf(name);
  const col = {
    type: idx('type'), direct: idx('directparty'), indirect: idx('indirectparty'),
    instr: header.findIndex(h => h.startsWith('instrument')), recorded: idx('recorded'),
    town: idx('townname'), block: idx('block'), lot: idx('lot'), qualifier: idx('qualifier'),
    book: idx('book'), page: idx('page'),
    // Present only in a re-uploaded export (the team's master sheet); a raw
    // clerk export has neither, and leaving them out then keeps the saved
    // statuses and dockets instead of blanking them.
    courtStatus: idx('courtcasestatus'), courtDocket: idx('docketnumber'),
  };
  if (col.direct < 0 || col.instr < 0) {
    throw new Error('Not a Burlington County Clerk export (needs Direct Party and Instrument # columns)');
  }
  const courtCols = [col.courtStatus, col.courtDocket].filter(i => i >= 0);
  const courtHeader = [
    ...(col.courtStatus >= 0 ? ['Court Case Status'] : []),
    ...(col.courtDocket >= 0 ? ['Docket Number'] : []),
  ];

  const out = [['Party Code', 'Name', 'Cross Name', 'Date', 'Type', 'Book Type', 'Book', 'Page', 'Town', 'Lot', 'Block', 'Instr#', ...courtHeader].join(',')];
  const seen = new Set();
  let droppedGovernment = 0;
  const cell = (v, i) => (i >= 0 ? (v[i] || '').trim() : '');
  const csvField = value => (/[",]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  const emit = (partyCode, name, cross, v) => {
    const instr = cell(v, col.instr);
    const key = `${instr}|${partyCode}|${name}`;
    if (!instr || !name || seen.has(key)) return;
    seen.add(key);
    const town = cell(v, col.town);
    // Camden's Lot column carries the condo qualifier glued on ("2C505A"),
    // which splitLotQualifier() takes apart again for the parcel lookup.
    const lot = cell(v, col.lot) + cell(v, col.qualifier).replace(/\s+/g, '');
    out.push([
      partyCode, name, cross, cell(v, col.recorded), cell(v, col.type) || 'LIS PENDENS', '',
      cell(v, col.book), cell(v, col.page), town === 'UNKNOWN' ? '' : town, lot, cell(v, col.block), instr,
      ...courtCols.map(i => cell(v, i)),
    ].map(csvField).join(','));
  };

  for (let i = 1; i < lines.length; i++) {
    const v = parseCSVLine(lines[i]);
    const owner = cell(v, col.direct);
    const lender = cell(v, col.indirect);
    // The lender row first, so it is the case's primary plaintiff.
    emit('D', lender, owner, v);
    if (isGovernmentParty(owner)) { droppedGovernment++; continue; }
    emit('R', owner, lender, v);
  }

  const parsed = parseCamdenCSV(out.join('\n'), {
    county: 'Burlington',
    source: 'Burlington County Clerk - Lis Pendens',
  });
  parsed.totalRows = lines.length - 1;
  parsed.importMetadata = { ...parsed.importMetadata, droppedGovernmentRows: droppedGovernment };
  return parsed;
}

// ============================================================
// ArcGIS REST API Query
// ============================================================
// Resolves { features } on success or { failed, reason } on any transport,
// HTTP or API-level error. These MUST stay distinguishable: an error that
// looks like an empty result silently turns a real property into
// "No parcel match found", and concurrency makes those errors routine.
function httpsGetOnce(url) {
  return new Promise((resolve) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PropertyResearch/1.0)' },
      timeout: 45000,
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode !== 200) {
          resolve({ failed: true, reason: `HTTP ${res.statusCode}` });
          return;
        }
        try {
          const parsed = JSON.parse(data);
          // ArcGIS reports query problems as { error: { ... } } with HTTP 200.
          if (parsed.error) {
            resolve({ failed: true, reason: `API: ${parsed.error.message || JSON.stringify(parsed.error)}` });
            return;
          }
          resolve({ features: parsed.features || [] });
        } catch (e) {
          resolve({ failed: true, reason: `bad JSON: ${data.substring(0, 120)}` });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ failed: true, reason: 'timeout' }); });
    req.on('error', (err) => resolve({ failed: true, reason: err.message }));
  });
}

async function httpsGet(url, attempts = 3) {
  let last = { failed: true, reason: 'no attempt' };
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await delay(1000 * i);   // linear backoff: 1s, 2s
    last = await httpsGetOnce(url);
    if (!last.failed) return last;
  }
  console.log(`     query failed after ${attempts} attempts: ${last.reason}`);
  return last;
}

function buildQueryUrl(where) {
  const params = new URLSearchParams({
    where,
    outFields: OUT_FIELDS,
    returnGeometry: 'false',
    f: 'json'
  });
  return `${ARCGIS_URL}?${params.toString()}`;
}

// ArcGIS string literals are single-quoted; escape any embedded quote.
function sqlQuote(value) {
  return String(value == null ? '' : value).replace(/'/g, "''");
}

// The Clerk's Lot column concatenates the lot with its condo/unit qualifier
// (e.g. "2C505A" = lot 2, qualifier C505A), but MOD-IV keeps them in separate
// PCLLOT / PCLQCODE fields.
function splitLotQualifier(lot) {
  const m = String(lot || '').trim().match(/^(\d+(?:\.\d+)?)\s*([A-Za-z][A-Za-z0-9\-.\/]*)$/);
  if (!m) return null;
  return { lot: m[1], qualifier: m[2].toUpperCase() };
}

// MOD-IV writes block/lot decimals with two digits ("339.30", "21.01"). When
// the Clerk sheet round-trips through Excel the value becomes a number, so
// "339.30" loses its trailing zero and arrives as "339.3" while "21.01" is
// left alone. A single decimal digit is therefore ambiguous - try both, and
// let the caller flag it when both turn out to be real parcels.
function decimalPadVariants(value) {
  const raw = String(value == null ? '' : value).trim();
  const m = raw.match(/^(\d+)\.(\d)$/);
  if (!m) return [raw];
  return [raw, `${m[1]}.${m[2]}0`, `${m[1]}.0${m[2]}`];
}

// MOD-IV usually zero-pads the numeric run in a condo qualifier to four
// digits ("C320" is stored "C0320"), but not always - "C702B" is stored
// verbatim while the Clerk sheet writes "C0702B". Try the value as given plus
// both paddings.
function qualifierVariants(qualifier) {
  const raw = String(qualifier || '').toUpperCase().replace(/\s+/g, '');
  const out = raw ? [raw] : [];
  const m = raw.match(/^([A-Z]+)(\d+)([A-Z0-9]*)$/);
  if (m) {
    const [, prefix, digits, suffix] = m;
    const stripped = digits.replace(/^0+/, '') || '0';
    for (const d of [stripped.padStart(4, '0'), stripped]) {
      const v = prefix + d + suffix;
      if (!out.includes(v)) out.push(v);
    }
  }
  return out;
}

function sqlInList(values) {
  return values.map(v => `'${sqlQuote(v)}'`).join(', ');
}

// Ordered lookup strategies, most exact first, so the common case still costs
// a single request.
function buildWhereClauses(munFilter, rawBlock, rawLot) {
  // Callers may hand us numbers straight out of the pipeline JSON. Some Clerk
  // rows also carry a doubled separator ("29..09", "35..02").
  const clean = (v) => String(v == null ? '' : v).trim().replace(/\.{2,}/g, '.').replace(/\s+/g, ' ');
  const block = clean(rawBlock);
  const lot = clean(rawLot);
  const b = sqlQuote(block);
  const l = sqlQuote(lot);
  const clauses = [`${munFilter} AND PCLBLOCK='${b}' AND PCLLOT='${l}'`];

  const blockStripped = block.replace(/^0+/, '') || '0';
  const lotStripped = lot.replace(/^0+/, '') || '0';
  if (blockStripped !== block || lotStripped !== lot) {
    clauses.push(`${munFilter} AND PCLBLOCK='${sqlQuote(blockStripped)}' AND PCLLOT='${sqlQuote(lotStripped)}'`);
  }

  const blockVars = decimalPadVariants(block);
  const lotVars = decimalPadVariants(lot);

  // A condo lot needs the block's padding variants too - block 433.2 with
  // qualifier C0238 only matches once the block is tried as 433.20.
  const split = splitLotQualifier(lot);
  if (split) {
    const splitLotVars = decimalPadVariants(split.lot);
    const qualVars = qualifierVariants(split.qualifier);
    clauses.push(`${munFilter} AND PCLBLOCK IN (${sqlInList(blockVars)}) AND PCLLOT IN (${sqlInList(splitLotVars)}) AND PCLQCODE IN (${sqlInList(qualVars)})`);
    clauses.push(`${munFilter} AND PCLBLOCK IN (${sqlInList(blockVars)}) AND PCLLOT IN (${sqlInList(splitLotVars)}) AND PCLQCODE LIKE '${sqlQuote(split.qualifier)}%'`);
  } else if (/^[A-Za-z]/.test(lot)) {
    // Qualifier with no lot prefix, e.g. lot "C2020".
    clauses.push(`${munFilter} AND PCLBLOCK IN (${sqlInList(blockVars)}) AND PCLQCODE IN (${sqlInList(qualifierVariants(lot))})`);
  }

  // Excel-mangled decimals; one query covers every padding combination so a
  // genuine tie is visible in a single result set.
  if (blockVars.length > 1 || lotVars.length > 1) {
    clauses.push(`${munFilter} AND PCLBLOCK IN (${sqlInList(blockVars)}) AND PCLLOT IN (${sqlInList(lotVars)})`);
  }

  // Last resort: the block may carry a decimal suffix the Clerk dropped
  // (625 -> 625.01). Anchored on the decimal point deliberately - a bare
  // '${b}%' also matches 1380/1381 for block 138, or 326 different blocks for
  // block 1 in Gloucester Twp, which invents addresses from unrelated blocks.
  if (!block.includes('.')) {
    clauses.push(`${munFilter} AND PCLBLOCK LIKE '${b}.%' AND PCLLOT='${l}'`);
  }
  return clauses;
}

// Throws on a genuine query failure so the caller records an error rather than
// mistaking a throttled request for "this parcel does not exist".
async function runClauses(clauses) {
  for (let i = 0; i < clauses.length; i++) {
    if (i > 0) await delay(300);
    const data = await httpsGet(buildQueryUrl(clauses[i]));
    if (data.failed) throw new Error(`Parcel lookup failed (${data.reason})`);
    if (data.features.length) return data.features;
  }
  return [];
}

// All features belonging to the highest-priority candidate municipality.
function pickByCandidate(features, candidates) {
  for (const code of candidates) {
    const matches = features.filter(f => ((f.attributes || {}).PCL_MUN || '').trim() === code);
    if (matches.length) return { code, matches };
  }
  return null;
}

const parcelKey = (f) => {
  const a = f.attributes || {};
  return [a.PCLBLOCK, a.PCLLOT, a.PCLQCODE, (a.PROP_LOC || '').trim()].join('|');
};

// Search the whole county by block/lot in one pass and let the candidate
// municipalities *rank* the results, rather than querying each town in turn.
// Costs the same single request in the common case, and still finds the parcel
// when the Clerk's town label is wrong.
async function queryParcel(munCodes, block, lot, county) {
  const profile = countyProfile(county);
  // Accepts { trusted, nearby } from resolveMunCodes, or a plain array.
  const spec = Array.isArray(munCodes) || !munCodes || typeof munCodes === 'string'
    ? { trusted: (Array.isArray(munCodes) ? munCodes : [munCodes]).filter(Boolean), nearby: [] }
    : munCodes;
  const trusted = (spec.trusted || []).filter(Boolean);
  const nearby = (spec.nearby || []).filter(Boolean);
  const candidates = trusted;

  // Fast path: an exact PCL_MUN match runs ~25% quicker than the LIKE '04%'
  // scan, and the labelled town is right the overwhelming majority of the
  // time. Only widen when it misses.
  if (candidates.length) {
    const primary = await runClauses(buildWhereClauses(`PCL_MUN='${sqlQuote(candidates[0])}'`, block, lot));
    const addressedPrimary = primary.filter(f => ((f.attributes || {}).PROP_LOC || '').trim());
    // A single clean hit needs no county-wide confirmation; anything else
    // (nothing, no address, or a tie) falls through to the full search.
    if (addressedPrimary.length && new Set(addressedPrimary.map(parcelKey)).size === 1) {
      const result = toParcelResult(addressedPrimary, county);
      result.matchedVia = 'primary';
      return result;
    }
  }

  const features = await runClauses(buildWhereClauses(profile.munFilter, block, lot));
  if (!features.length) return null;

  const hit = pickByCandidate(features, candidates);
  const nearbyHit = hit ? null : pickByCandidate(features, nearby);
  let scoped, matchedVia;
  if (hit) {
    scoped = hit.matches;
    matchedVia = hit.code === candidates[0] ? 'primary' : 'alias';
  } else if (nearbyHit) {
    // A neighbouring municipality carries this block/lot. Plausible, but the
    // label named a different real town, so it only earns a suggestion.
    scoped = nearbyHit.matches;
    matchedVia = 'nearby-town';
  } else {
    // No candidate town matched. Block/lot pairs repeat across municipalities,
    // so only accept a county-wide hit when it points at a single town.
    const distinctMuns = new Set(features.map(f => ((f.attributes || {}).PCL_MUN || '').trim()));
    if (distinctMuns.size > 1) {
      return {
        ambiguous: true,
        reason: 'multiple municipalities',
        candidates: [...new Set(features.map(f => ((f.attributes || {}).MUN_NAME || '').trim()))],
        matchCount: features.length,
      };
    }
    scoped = features;
    matchedVia = 'county-wide';
  }

  // MOD-IV carries plenty of parcels with a blank PROP_LOC. That is a missing
  // address, not a failed match - the valuation fields are still usable.
  const addressed = scoped.filter(f => ((f.attributes || {}).PROP_LOC || '').trim());
  if (!addressed.length) {
    const result = toParcelResult(scoped, county);
    result.matchedVia = matchedVia;
    result.noAddressOnFile = true;
    return result;
  }

  // A padding tie (block 21.01 vs 21.10) or an unqualified condo lot resolves
  // to several real addresses. Guessing would put a wrong address on a lead.
  const distinctParcels = new Set(addressed.map(parcelKey));
  if (distinctParcels.size > 1) {
    return {
      ambiguous: true,
      reason: 'multiple parcels',
      candidates: addressed.slice(0, 4).map(f => {
        const a = f.attributes || {};
        return `blk ${a.PCLBLOCK} lot ${a.PCLLOT}${a.PCLQCODE ? ' q' + a.PCLQCODE : ''} = ${(a.PROP_LOC || '').trim()}`;
      }),
      matchCount: distinctParcels.size,
    };
  }

  const result = toParcelResult(addressed, county);
  result.matchedVia = matchedVia;

  // Either a neighbouring municipality carries this block/lot, or nothing in
  // the labelled town does and the county-wide scan landed elsewhere. Both are
  // out-of-town matches: suggest, do not assert.
  if (matchedVia === 'nearby-town' || (matchedVia === 'county-wide' && candidates.length)) {
    return {
      needsReview: true,
      reason: 'block/lot found outside the labelled town',
      suggestion: result,
    };
  }
  return result;
}

function toParcelResult(features, county) {
  const attrs = features[0].attributes || {};
  return {
    propertyAddress: (attrs.PROP_LOC || '').trim(),
    municipality: (attrs.MUN_NAME || '').trim(),
    uspsTown: uspsPlaceForParcel(attrs, county),
    uspsZip: uspsZipForParcel(attrs),
    propertyClass: attrs.PROP_CLASS || '',
    buildingDesc: (attrs.BLDG_DESC || '').trim(),
    landValue: attrs.LAND_VAL,
    improvementValue: attrs.IMPRVT_VAL,
    netValue: attrs.NET_VALUE,
    salePrice: attrs.SALE_PRICE,
    saleDate: attrs.DEED_DATE,
    yearConstructed: attrs.YR_CONSTR,
    acreage: attrs.CALC_ACRE,
    dwellingUnits: attrs.DWELL != null ? attrs.DWELL : null,
    matchedBlock: attrs.PCLBLOCK,
    matchedLot: attrs.PCLLOT,
    matchedQualifier: (attrs.PCLQCODE || '').trim(),
    matchedMunCode: (attrs.PCL_MUN || '').trim(),
    matchCount: features.length,
  };
}

// ============================================================
// Main enrichment pipeline
// ============================================================
async function enrichCamdenCases(data, options = {}) {
  const { testMode = false, testLimit = 10, reverify = false } = options;
  let cases = data.cases || [];

  if (testMode) {
    cases = cases.slice(0, testLimit);
    console.log(`⚡ TEST MODE: Processing ${testLimit} of ${data.cases.length} cases`);
  }

  const total = cases.length;
  let found = 0, notFound = 0, skipped = 0, errors = 0;
  // Non-success outcomes worth telling apart on a full-county run.
  let ambiguous = 0, needsReview = 0, noAddressOnFile = 0;
  // Auditing addresses an earlier run already stored.
  let verified = 0, disagreed = 0, unconfirmed = 0;

  console.log(`\n🏠 ${countyProfile((cases[0] || {}).county).label} County Address Enrichment`);
  console.log(`${'='.repeat(50)}`);
  console.log(`Cases: ${total}`);
  console.log(`API: NJ MOD-IV ArcGIS REST\n`);

  // The NJ ArcGIS service costs ~6s per query, so a full county re-resolve is
  // hours long when run one at a time. Three in flight keeps this feature
  // usable without the memory footprint that forced the scrapers to 1.
  const ADDRESS_CONCURRENCY = 3;

  async function processCase(c, i) {
    const prefix = `  ${i + 1}/${total}`;

    if (c.propertyAddress && reverify && c.block && c.lot) {
      // Audit an address resolved by an earlier run. Older code took the first
      // parcel a query returned with no ambiguity check, and its block
      // fallback could reach unrelated blocks, so a stored address is not
      // self-evidently right. Disagreements are flagged, never overwritten -
      // the stored value may be a manual correction.
      try {
        const result = await queryParcel(resolveMunCodes(c.town, c.county), c.block, c.lot, c.county);
        const found = (result && !result.ambiguous && !result.needsReview && result.propertyAddress) || '';
        const same = found && found.toUpperCase() === String(c.propertyAddress).toUpperCase();

        // The parcel is in hand either way - take the place name and
        // municipality code off it while we are here.
        if (result && !result.ambiguous && !result.needsReview) {
          if (c.uspsVersion !== USPS_LOOKUP_VERSION) setUspsFields(c, result);
          if (!c.munCode && result.matchedMunCode) c.munCode = result.matchedMunCode;
        }

        if (same) {
          c.addressVerifiedAt = new Date().toISOString();
          delete c.addressDisagreement;
          verified++;
        } else if (found) {
          c.addressDisagreement = { stored: c.propertyAddress, found, municipality: result.municipality };
          console.log(`${prefix} ⚠ ${c.instrumentNumber} B:${block} L:${lot} → STORED '${c.propertyAddress}' but lookup says '${found}'`);
          disagreed++;
        } else {
          const why = result && result.ambiguous ? `ambiguous (${result.reason})`
            : result && result.needsReview ? 'only matches outside the labelled town'
            : result && result.noAddressOnFile ? 'parcel has no address on file'
            : 'no parcel match';
          c.addressDisagreement = { stored: c.propertyAddress, found: '', reason: why };
          console.log(`${prefix} ⚠ ${c.instrumentNumber} B:${block} L:${lot} → STORED '${c.propertyAddress}' unconfirmable: ${why}`);
          unconfirmed++;
        }
      } catch (e) {
        console.log(`${prefix} ⚠ ${c.instrumentNumber} - reverify failed: ${e.message}`);
        errors++;
      }
      skipped++;
      return;
    }

    if (c.propertyAddress) {
      // Backfill missing fields from already-enriched cases. c.uspsTown is
      // checked against undefined, not falsiness - '' means "asked, and the
      // mailing address had no place name to give", which must not re-query
      // on every run. A case answered by older place-name logic is NOT re-asked
      // just for that (it would mean a lookup for every resolved case); it is
      // updated when it is looked up anyway, for the fields above.
      const needsBackfill = (!c.lastSaleDate || c.dwellingUnits == null
        || c.uspsTown === undefined || !c.munCode) && c.town && c.block && c.lot;
      if (needsBackfill) {
        await delay(400);
        try {
          const result = await queryParcel(resolveMunCodes(c.town, c.county), c.block, c.lot, c.county);
          if (result && !result.ambiguous) {
            if (!c.lastSaleDate && result.saleDate) {
              c.lastSaleDate = result.saleDate;
            }
            if (c.dwellingUnits == null && result.dwellingUnits != null) {
              c.dwellingUnits = result.dwellingUnits;
            }
            if (!result.needsReview) {
              if (c.uspsVersion !== USPS_LOOKUP_VERSION) setUspsFields(c, result);
              if (!c.munCode && result.matchedMunCode) c.munCode = result.matchedMunCode;
            }
          }
        } catch (e) {}
      }
      skipped++;
      return;
    }

    const town = normalizeTownName(c.town);
    const block = (c.block || '').trim();
    const lot = (c.lot || '').trim();
    const munCodes = resolveMunCodes(town, c.county);

    if (!munCodes.trusted.length && !munCodes.nearby.length) {
      // Not fatal - queryParcel still searches the whole county by block/lot.
      console.log(`${prefix} ℹ ${c.instrumentNumber} - Unmapped town '${town}', searching county-wide`);
    }

    if (!block || !lot) {
      console.log(`${prefix} ⚠ ${c.instrumentNumber} - Missing block/lot`);
      c.enrichmentError = 'Missing block or lot';
      errors++;
      return;
    }

    await delay(400);

    try {
      const result = await queryParcel(munCodes, block, lot, c.county);

      if (result && result.ambiguous) {
        c.enrichmentError = `Ambiguous (${result.reason}): ${result.candidates.join(' | ')}`;
        c.enrichmentAmbiguous = result.candidates;
        const where = result.reason === 'multiple municipalities'
          ? `not in ${town}; block/lot exists in ${result.matchCount} other towns`
          : `${result.matchCount} candidate parcels within ${town}`;
        console.log(`${prefix} ❓ ${c.instrumentNumber} B:${block} L:${lot} → ambiguous, ${where}`);
        ambiguous++;
      } else if (result && result.needsReview) {
        const s = result.suggestion;
        c.enrichmentError = `Needs review - ${result.reason}: suggests ${s.propertyAddress} (${s.municipality})`;
        c.suggestedAddress = s.propertyAddress;
        c.suggestedMunicipality = s.municipality;
        console.log(`${prefix} 🔍 ${c.instrumentNumber} B:${block} L:${lot} → needs review, suggests ${s.propertyAddress} (${s.municipality})`);
        needsReview++;
      } else if (result && result.noAddressOnFile) {
        // Keep the valuation data - only the street address is missing.
        c.assessedValue = result.netValue;
        c.landValue = result.landValue;
        c.improvementValue = result.improvementValue;
        c.propertyClass = result.propertyClass;
        c.dwellingUnits = result.dwellingUnits;
        c.resolvedMunicipality = result.municipality;
        c.enrichmentError = 'Parcel found but MOD-IV has no street address on file';
        console.log(`${prefix} ⃠ ${c.instrumentNumber} B:${block} L:${lot} → parcel found, no address on file`);
        noAddressOnFile++;
      } else if (result && result.propertyAddress) {
        c.propertyAddress = result.propertyAddress;
        c.assessedValue = result.netValue;
        c.landValue = result.landValue;
        c.improvementValue = result.improvementValue;
        c.buildingDesc = result.buildingDesc;
        c.yearConstructed = result.yearConstructed;
        c.lastSalePrice = result.salePrice;
        c.lastSaleDate = result.saleDate;
        c.propertyClass = result.propertyClass;
        c.dwellingUnits = result.dwellingUnits;
        // '' is a real answer here - the mailing address could not vouch for a
        // place name - so the field is always written, never left undefined.
        setUspsFields(c, result);
        c.munCode = result.matchedMunCode || '';
        c.enrichmentSource = 'NJ MOD-IV via ArcGIS REST';
        c.enrichedAt = new Date().toISOString();
        c.enrichmentError = '';
        c.resolvedMunicipality = result.municipality;
        // Surface, rather than silently correct, a Clerk town label that turned
        // out to belong to a different municipality.
        c.townMismatch = result.matchedVia !== 'primary'
          ? `Clerk town '${town}' resolved to ${result.municipality}`
          : '';

        const val = result.netValue ? `$${result.netValue.toLocaleString()}` : 'N/A';
        const via = result.matchedVia === 'primary' ? '' : ` [via ${result.matchedVia}: ${result.municipality}]`;
        console.log(`${prefix} ✅ ${c.instrumentNumber} B:${block} L:${lot} → ${result.propertyAddress} (${val})${via}`);
        found++;
      } else {
        c.enrichmentError = 'No parcel match found';
        console.log(`${prefix} ❌ ${c.instrumentNumber} B:${block} L:${lot} in ${town} → Not found`);
        notFound++;
      }
    } catch (err) {
      c.enrichmentError = err.message;
      console.log(`${prefix} ⚠ ${c.instrumentNumber} - Error: ${err.message}`);
      errors++;
    }
  }

  // Hand each worker the next index; counters stay safe because Node runs the
  // synchronous parts of processCase to completion between awaits.
  let cursor = 0;
  async function worker() {
    while (cursor < cases.length) {
      const i = cursor++;
      await processCase(cases[i], i);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(ADDRESS_CONCURRENCY, cases.length) }, worker)
  );

  // Update data object
  if (testMode) {
    // In test mode, only update the cases we processed
    for (let i = 0; i < cases.length; i++) {
      data.cases[i] = scoreCamdenCase(cases[i]);
    }
  }

  if (!testMode) {
    data.cases = (data.cases || []).map(scoreCamdenCase);
  }

  data.enrichmentSummary = {
    enrichedAt: new Date().toISOString(),
    source: 'NJ MOD-IV via ArcGIS REST API',
    totalCases: total,
    addressesFound: found,
    notFound,
    ambiguous,
    needsReview,
    noAddressOnFile,
    verified,
    disagreed,
    unconfirmed,
    skipped,
    errors,
    hitRate: (total - skipped) > 0 ? `${(found / (total - skipped) * 100).toFixed(1)}%` : 'N/A',
  };

  console.log(`\n${'='.repeat(50)}`);
  console.log(`📊 ENRICHMENT SUMMARY`);
  console.log(`  Addresses found: ${found} ✅`);
  console.log(`  No parcel at all: ${notFound} ❌`);
  console.log(`  Ambiguous (needs a pick): ${ambiguous} ❓`);
  console.log(`  Found outside labelled town: ${needsReview} 🔍`);
  console.log(`  Parcel exists, no address on file: ${noAddressOnFile} ⃠`);
  if (reverify) {
    console.log(`  Re-verified unchanged: ${verified} | DISAGREEMENTS: ${disagreed} | unconfirmable: ${unconfirmed}`);
  }
  console.log(`  Skipped: ${skipped} | Errors: ${errors}`);
  if ((total - skipped) > 0) {
    console.log(`  Hit rate: ${found}/${total - skipped} = ${(found / (total - skipped) * 100).toFixed(1)}%`);
  }

  return data;
}

module.exports = {
  parseCSVLine,
  parseCamdenCSV,
  parseBurlingtonCSV,
  isGovernmentParty,
  countyProfile,
  enrichCamdenCases,
  scoreCamdenCase,
  classifyCourtCaseType,
  classifyPlaintiff,
  classifyDefendant,
  TOWN_TO_MUN_CODE,
  LOCALITY_TO_MUN_CODES,
  normalizeTownName,
  townNameVariants,
  resolveMunCodes,
  splitLotQualifier,
  queryParcel
};
