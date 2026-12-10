// Camden County Log: the team's property tracker (replaces the Excel workbook's
// Camden Search Log / Priority / UC / Sheriff Sale Track / Not Pursuing tabs).
//
// Everything lives in one JSON file:
//   { settings: { sellingPct, renoDefault, updatedBy, updatedAt },
//     properties: { [id]: property } }
// Writes are serialized so two people saving at once can't overwrite each other,
// and edits are field-by-field so they only touch what was changed.

const fs = require('fs').promises;
const crypto = require('crypto');

// sheriff: going to (or on) sheriff sale. reo: plaintiff-owned (bank-owned) after
// the sale. Each has its own column layout (STAGE_LAYOUTS) and a reach-out log
// in place of visits.
const STAGES = ['log', 'review', 'pursue', 'track', 'sheriff', 'reo', 'uc', 'pass'];
const STAGE_NAMES = {
  log: 'Log', review: 'To Review', pursue: 'Pursue', track: 'Continue to Track',
  sheriff: 'Sheriff Sale', reo: 'REO', uc: 'Under Contract', pass: 'Pass'
};
const PURSUE_VALUES = ['', 'Yes', 'Maybe', 'No'];

const DEFAULT_SETTINGS = { sellingPct: 0.05, renoDefault: 10000 };

// Fields anyone with an identity may edit, and how each is cleaned.
const TEXT_FIELDS = {
  address: 300, timeSensitivity: 300, lienType: 80, visitDate: 80, docket: 40,
  sheriffSaleDate: 80, oneDriveLink: 2000, passReason: 2000,
  plaintiff: 300, plaintiffContact: 2000
};
// YYYY-MM-DD dates; '' clears.
const DATE_FIELDS = ['plaintiffOwnedDate', 'reachFollowUp'];
const REACH_METHODS = ['Email', 'Call', 'Voicemail', 'Text', 'Letter', 'Other'];
const NUMBER_FIELDS = ['debt', 'zestimate', 'worstCaseDebt', 'renoOverride', 'offerNet', 'upsetPrice'];

// ---- Columns ----------------------------------------------------------------
// One column layout shared by every table. Built-in columns can be renamed,
// reordered and hidden; team-made ("custom") columns can also be deleted.
// Address always comes first. "Why we passed" is not here: it shows on Pass only.
const BUILTIN_COLUMNS = [
  ['address', false], ['goback', false], ['time', false], ['latest', false], ['visits', false], ['sheriff', false], ['upset', true],
  ['debt', false], ['zest', false], ['margin', false], ['offer', false], ['profit', false],
  ['acq', false], ['stage', false], ['lien', false], ['court', false],
  ['logged', false], ['signoff', false], ['comments', false]
];
// The REO table's own layout: plaintiff, upset at the sale, when the plaintiff
// took it, the plaintiff's contact info and the reach-out log.
const REO_BUILTIN_COLUMNS = [
  ['address', false], ['owned', false], ['plaintiff', false], ['upset', false], ['reach', false], ['followup', false],
  ['contact', false], ['sheriff', false], ['latest', false], ['zest', false], ['offer', true], ['stage', false],
  ['court', false], ['logged', false], ['comments', false]
];
// The Sheriff Sale table's own layout: the sale, the numbers, and the plaintiff side.
const SHERIFF_BUILTIN_COLUMNS = [
  ['address', false], ['sheriff', false], ['upset', false], ['plaintiff', false], ['debt', false], ['zest', false],
  ['margin', false], ['estval', false], ['estspread', false], ['contact', false], ['reach', false], ['followup', false], ['latest', false], ['time', true],
  ['offer', true], ['owned', true], ['stage', false], ['court', false], ['logged', false], ['comments', false]
];
const BUILTIN_IDS = new Set(BUILTIN_COLUMNS.map(([id]) => id));
// Tables with their own column layout, and the data key each is stored under.
const STAGE_LAYOUTS = {
  reo: { key: 'reoColumns', builtins: REO_BUILTIN_COLUMNS, ids: new Set(REO_BUILTIN_COLUMNS.map(([id]) => id)) },
  sheriff: { key: 'sheriffColumns', builtins: SHERIFF_BUILTIN_COLUMNS, ids: new Set(SHERIFF_BUILTIN_COLUMNS.map(([id]) => id)) }
};
const CUSTOM_TYPES = ['text', 'number', 'money', 'date', 'dropdown', 'person', 'checkbox', 'link'];
const MAX_CUSTOM_COLUMNS = 40;

function cleanColumnDef(c, builtinIds = BUILTIN_IDS) {
  if (!c || typeof c !== 'object') return null;
  if (builtinIds.has(c.id)) {
    const out = { id: c.id };
    if (c.hidden && c.id !== 'address') out.hidden = true;
    const label = cleanText(c.label, 60);
    if (label) out.label = label;
    return out;
  }
  if (!c.custom) return null;
  const name = cleanText(c.name, 60);
  if (!name || !CUSTOM_TYPES.includes(c.type)) return null;
  const id = /^c_[a-f0-9]{6,24}$/.test(String(c.id || '')) ? c.id : 'c_' + newId();
  const out = { id, custom: true, name, type: c.type };
  if (c.type === 'dropdown') {
    const seen = new Set();
    out.options = (Array.isArray(c.options) ? c.options : [])
      .map(o => cleanText(o, 40)).filter(o => o && !seen.has(o.toLowerCase()) && seen.add(o.toLowerCase()))
      .slice(0, 30);
  }
  if (c.hidden) out.hidden = true;
  return out;
}

// Stored layout plus any built-in column added since it was saved, address first.
// set: a STAGE_LAYOUTS table ('reo', 'sheriff'); anything else is the shared layout.
function normalizeColumns(list, set) {
  const own = STAGE_LAYOUTS[set];
  const builtins = own ? own.builtins : BUILTIN_COLUMNS;
  const builtinIds = own ? own.ids : BUILTIN_IDS;
  const out = [];
  const have = new Set();
  let customCount = 0;
  for (const raw of Array.isArray(list) ? list : []) {
    const c = cleanColumnDef(raw, builtinIds);
    if (!c || have.has(c.id)) continue;
    if (c.custom && ++customCount > MAX_CUSTOM_COLUMNS) continue;
    have.add(c.id);
    out.push(c);
  }
  if (!have.has('address')) { out.unshift({ id: 'address' }); have.add('address'); }
  builtins.forEach(([id, hidden], i) => {
    if (have.has(id)) return;
    const def = hidden ? { id, hidden: true } : { id };
    // Slot a new built-in in after the built-in that precedes it by default.
    const prev = builtins.slice(0, i).reverse().find(([pid]) => have.has(pid));
    const at = prev ? out.findIndex(c => c.id === prev[0]) + 1 : out.length;
    out.splice(at, 0, def);
    have.add(id);
  });
  const ai = out.findIndex(c => c.id === 'address');
  const [addr] = out.splice(ai, 1);
  delete addr.hidden;
  out.unshift(addr);
  return out;
}

function cleanCustomValue(col, value, users) {
  if (value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)) return { clear: true };
  switch (col.type) {
    case 'text': case 'link': return { value: cleanText(value, 2000) };
    case 'number': case 'money': {
      const n = cleanNumber(value);
      return n === undefined ? { error: `${col.name} must be a number` } : (n === null ? { clear: true } : { value: n });
    }
    case 'date': {
      const s = cleanText(value, 10);
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? { value: s } : { error: `${col.name} must be a date` };
    }
    case 'dropdown':
      return (col.options || []).includes(value) ? { value } : { error: `${value} is not an option for ${col.name}` };
    case 'person': {
      const list = (Array.isArray(value) ? value : [value]).map(u => String(u).toUpperCase()).filter(u => users.includes(u));
      return list.length ? { value: Array.from(new Set(list)) } : { clear: true };
    }
    case 'checkbox': return value === true || value === 'true' ? { value: true } : { clear: true };
    default: return { error: 'Unknown column type' };
  }
}

function todayISO() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); // YYYY-MM-DD
}
const NICKNAMES = { GIG: 'GC', BIAGIO: 'BC' };

// Old free-text visit dates ("BC 10.25", "GC 11/21", "10.25.2026") -> a visit entry.
function parseVisitText(text, users) {
  const s = String(text || '').trim();
  if (!s || s === '-') return null;
  const up = s.toUpperCase();
  let by = (up.match(/\b(GC|BC|GL)\b/) || [])[1] || null;
  if (!by) for (const [nick, u] of Object.entries(NICKNAMES)) if (up.includes(nick)) by = u;
  if (by && users && !users.includes(by)) by = null;
  const m = s.match(/(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?/);
  let date = null;
  if (m) {
    let y = m[3] ? Number(m[3]) : 2026;
    if (y < 100) y += 2000;
    const mo = Number(m[1]), d = Number(m[2]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) date = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  const leftover = up.replace(/\b(GC|BC|GL|GIG|BIAGIO)\b/g, '').replace(/[\d./\-\s]/g, '');
  if (!date) return null; // "not visited" and the like aren't visits
  return { by, date, note: leftover ? s : '' };
}

// Reads a GO BACK flag out of old Excel visit notes: "[GO BACK] 12/30/2026",
// "BC GOING BACK 11/29", "Biagio go back" -> kind "back" (red GO BACK).
// "Need to go", "BC GOING 11/29", "not visited" -> kind "first" (amber TO VISIT).
// A date only counts when it directly follows the GO / GOING / GO BACK words.
const GO_BACK_RE = /\bGO(?:ING)?\s*BACK\b/i;
const FIRST_VISIT_RE = /\bNEED\s+TO\s+(?:GO|VISIT)\b|\bNOT\s+VISITED\b|\bGOING\b/i;
const FLAG_KINDS = ['back', 'first'];
function goBackFromText(text, at) {
  const s = String(text || '');
  const kind = GO_BACK_RE.test(s) ? 'back' : FIRST_VISIT_RE.test(s) ? 'first' : null;
  if (!kind) return null;
  // "BC visited ... gig going 10.25": already visited, so not a first visit.
  if (kind === 'first' && /\bVISITED\b/i.test(s) && !/\bNOT\s+VISITED\b/i.test(s)) return null;
  const up = s.toUpperCase();
  const by = new Set((up.match(/\b(GC|BC|GL)\b/g) || []));
  for (const [nick, u] of Object.entries(NICKNAMES)) if (up.includes(nick)) by.add(u);
  let due = null;
  const m = s.match(/\bGO(?:ING)?(?:\s*BACK)?\]?\s*(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/i);
  if (m) {
    let y = m[3] ? Number(m[3]) : 2026;
    if (y < 100) y += 2000;
    const mo = Number(m[1]), d = Number(m[2]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) due = y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  }
  return { kind, by: Array.from(by), due, note: s.trim().slice(0, 300), setBy: 'Imported', setAt: at || new Date().toISOString() };
}
// One-time: turn an imported "GO BACK" visit note into the flag (and put the
// named people on their To-visit lists).
function migrateGoBack(p) {
  if ('goBack' in p) return;
  p.goBack = null;
  if (p.stage === 'pass') return;
  const note = (p.comments || []).find(c => c.author === 'Imported' && /^Visit notes \(from Excel\):/.test(c.text || '') &&
    (GO_BACK_RE.test(c.text) || FIRST_VISIT_RE.test(c.text)));
  if (!note) return;
  const g = goBackFromText(String(note.text).replace(/^Visit notes \(from Excel\):\s*/, ''), note.at);
  if (!g) return;
  if (g.kind === 'first' && (p.visits || []).length) return; // someone has already been
  p.goBack = g;
}
// One-time: old "Assigned to" picks become (or join) the Follow-up flag, which now
// drives the To-visit tabs. Leaves assignedTo empty, so it only ever runs once.
function migrateAssignments(p) {
  const list = Array.isArray(p.assignedTo) ? p.assignedTo.filter(Boolean) : [];
  p.assignedTo = [];
  if (!list.length || p.stage === 'pass') return;
  if (p.goBack) {
    p.goBack.by = Array.from(new Set((p.goBack.by || []).concat(list)));
  } else {
    p.goBack = { kind: (p.visits || []).length ? 'back' : 'first', by: list, due: null, note: '',
      setBy: 'Camden Log', setAt: p.updatedAt || p.createdAt || new Date().toISOString() };
  }
}
function clearGoBack(p, by, why) {
  if (!p.goBack) return false;
  const label = p.goBack.kind === 'first' ? 'TO VISIT' : 'GO BACK';
  p.goBack = null;
  addHistory(p, by, label + ' cleared' + (why ? ' (' + why + ')' : ''));
  return true;
}

// Moves an old visitDate string into the visits list (stable id so it can be removed).
function migrateVisits(p) {
  if (Array.isArray(p.visits)) return;
  p.visits = [];
  const v = parseVisitText(p.visitDate);
  if (v) p.visits.push({ id: 'm' + p.id, by: v.by, date: v.date, note: v.note, loggedBy: 'Imported', at: p.createdAt || null });
  p.visitDate = '';
}

function shortDate(d = new Date()) {
  return d.toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'numeric', day: 'numeric' });
}

function newId() {
  return crypto.randomBytes(6).toString('hex');
}

function cleanText(value, max) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\r\n/g, '\n').trim().slice(0, max);
}

// Accepts 125000, "125,000", "$125k" style input; '' / null clears the field.
function cleanNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
  let s = String(value).trim().replace(/[$,\s]/g, '');
  if (!s) return null;
  let mult = 1;
  if (/k$/i.test(s)) { mult = 1000; s = s.slice(0, -1); }
  const neg = /^\(.*\)$/.test(s);
  if (neg) s = s.slice(1, -1);
  const n = Number(s);
  if (!Number.isFinite(n)) return undefined; // not a number: reject the edit
  return Math.round((neg ? -n : n) * mult * 100) / 100;
}

// Percent as a fraction: "5", "5%", 0.05 all mean 5%.
function cleanPct(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(String(value).replace(/[%\s]/g, ''));
  if (!Number.isFinite(n) || n < 0) return undefined;
  const frac = n > 1 ? n / 100 : n;
  return frac > 0.5 ? undefined : Math.round(frac * 10000) / 10000;
}

function blankProperty(fields = {}) {
  const now = new Date().toISOString();
  return {
    id: newId(),
    stage: 'log',
    address: '',
    timeSensitivity: '',
    debt: null, zestimate: null, worstCaseDebt: null,
    renoOverride: null, sellingPctOverride: null, offerNet: null,
    lienType: '', pursue: '', docket: '',
    assignedTo: [],
    visits: [], // [{ id, by, date: 'YYYY-MM-DD', note, loggedBy, at }]
    goBack: null, // { by: ['BC'], due: 'YYYY-MM-DD' | null, note, setBy, setAt } — the red GO BACK flag
    custom: {},
    oneDriveLink: '', visitDate: '',
    sheriffSaleDate: '', upsetPrice: null,
    plaintiff: '', plaintiffOwnedDate: '', plaintiffContact: '', reachFollowUp: '',
    reachOuts: [], // REO: [{ id, date: 'YYYY-MM-DD', method, by, who, note, at }]
    sheriffAuto: null, // last values copied from the Sheriff Sales (CivilView) data
    caseLink: null,
    rank: null, // manual (dragged) order; lower is higher up
    loggedBy: null, loggedAt: null,
    signedOffBy: null, signedOffAt: null,
    passReason: '', passedBy: null, passedAt: null, prevStage: null,
    comments: [],
    history: [],
    createdAt: now,
    updatedAt: now,
    ...fields
  };
}

// Normalized street part of an address, for duplicate checks and court matching.
const STREET_WORDS = {
  AVENUE: 'AVE', AV: 'AVE', STREET: 'ST', ROAD: 'RD', DRIVE: 'DR', LANE: 'LN',
  BOULEVARD: 'BLVD', COURT: 'CT', PLACE: 'PL', TERRACE: 'TER', CIRCLE: 'CIR',
  PARKWAY: 'PKWY', HIGHWAY: 'HWY', PIKE: 'PK', PARK: 'PK',
  NORTH: 'N', NO: 'N', SOUTH: 'S', SO: 'S', EAST: 'E', WEST: 'W'
};
function streetKey(address) {
  const street = String(address || '').toUpperCase().split(/[,\n]/)[0];
  return street
    .replace(/[.#]/g, ' ')
    .replace(/\bUNIT\b.*$/, '')
    .split(/\s+/)
    .filter(Boolean)
    .map(w => STREET_WORDS[w] || w)
    .join(' ');
}
function cityWords(address) {
  const parts = String(address || '').toUpperCase().split(/[,\n]/).slice(1).join(' ');
  return new Set(parts.split(/[^A-Z]+/).filter(w => w.length > 2 && !['TWP', 'TOWNSHIP', 'BOROUGH', 'CITY'].includes(w)));
}

// ---- Contacts --------------------------------------------------------------
// One list shared by every county Log: plaintiffs, servicers and their attorneys
// work across counties. Properties link to them by id (p.contactIds).
const CONTACT_ROLES = ['Plaintiff', 'Servicer', 'Attorney', 'Asset manager', 'Broker', 'Other'];
const CONTACT_FIELDS = { name: 120, org: 160, title: 120, email: 200, phone: 60, notes: 3000 };

function cleanContact(input, existing) {
  const c = existing ? { ...existing } : {};
  for (const [f, max] of Object.entries(CONTACT_FIELDS)) if (f in (input || {})) c[f] = cleanText(input[f], max);
  if ('role' in (input || {})) c.role = CONTACT_ROLES.includes(input.role) ? input.role : 'Other';
  if (!c.role) c.role = 'Other';
  if (!c.name && c.org) c.name = c.org;   // a firm with no person yet goes by the firm
  if (!c.name) return { error: 'Give the contact a name (or a company)' };
  if (c.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email)) return { error: 'That email doesn\'t look right' };
  return { contact: c };
}

class JsonStore {
  constructor(file, empty) {
    this.file = file;
    this.empty = empty;
    this.writing = Promise.resolve();
  }
  async read() {
    try {
      return { ...this.empty(), ...JSON.parse(await fs.readFile(this.file, 'utf8')) };
    } catch (e) {
      if (e.code !== 'ENOENT') throw e; // never replace an unreadable file with an empty one
      return this.empty();
    }
  }
  update(mutate) {
    const run = this.writing.then(async () => {
      const data = await this.read();
      const result = await mutate(data);
      const tmp = this.file + '.tmp';
      await fs.writeFile(tmp, JSON.stringify(data));
      await fs.rename(tmp, this.file);
      return result;
    });
    this.writing = run.catch(() => {});
    return run;
  }
}

class CamdenLogStore {
  constructor(file) {
    this.file = file;
    this.writing = Promise.resolve();
  }

  async read() {
    let data;
    try {
      data = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e; // never replace an unreadable file with an empty one
      data = {};
    }
    data.settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
    data.properties = data.properties || {};
    data.columns = normalizeColumns(data.columns);
    for (const [set, l] of Object.entries(STAGE_LAYOUTS)) data[l.key] = normalizeColumns(data[l.key], set);
    for (const p of Object.values(data.properties)) { migrateVisits(p); migrateGoBack(p); migrateAssignments(p); }
    return data;
  }

  // Runs mutate(data) under the write lock and saves; resolves to mutate's return value.
  update(mutate) {
    const run = this.writing.then(async () => {
      const data = await this.read();
      const result = await mutate(data);
      const tmp = this.file + '.tmp';
      await fs.writeFile(tmp, JSON.stringify(data));
      await fs.rename(tmp, this.file);
      return result;
    });
    this.writing = run.catch(() => {});
    return run;
  }
}

function addHistory(p, by, text) {
  p.history = p.history || [];
  p.history.push({ at: new Date().toISOString(), by, text });
  if (p.history.length > 200) p.history = p.history.slice(-200);
}

function moveToStage(p, stage, by, reason) {
  if (!STAGES.includes(stage) || p.stage === stage) return;
  const from = p.stage;
  if (stage === 'pass') {
    p.prevStage = from;
    p.pursue = 'No';
    p.passedBy = by;
    p.passedAt = new Date().toISOString();
    if (reason !== undefined) p.passReason = cleanText(reason, TEXT_FIELDS.passReason);
  } else if (from === 'pass' && p.pursue === 'No') {
    p.pursue = '';
  }
  p.stage = stage;
  addHistory(p, by, `Moved from ${STAGE_NAMES[from] || from} to ${STAGE_NAMES[stage]}`
    + (stage === 'pass' && p.passReason ? ` — ${p.passReason}` : ''));
}

// Applies an edit from the page. Returns an error string, or null when applied.
// ctx: { users: ['GC','BC','GL'], columns: the shared column layout }.
function applyPatch(p, patch, by, ctx = {}) {
  const users = ctx.users || [];
  const changed = [];

  // Sign-off gate, checked before anything changes: Pursue, Track, Pass and Under Contract
  // only take signed-off properties. A signer (GC/BC) moving one in signs it off.
  let target = null;
  if ('stage' in patch && patch.stage !== p.stage) target = patch.stage;
  else if ('pursue' in patch && patch.pursue === 'No' && p.stage !== 'pass') target = 'pass';
  else if ('pursue' in patch && patch.pursue !== 'No' && p.pursue !== patch.pursue && p.stage === 'pass') {
    target = p.prevStage && p.prevStage !== 'pass' ? p.prevStage : 'review';
  }
  const gate = signOffGate(p, target, by, ctx);
  if (gate.error) return gate.error;
  p.custom = p.custom && typeof p.custom === 'object' ? p.custom : {};
  // "✓ Visited" on a To-visit list: stamp the visit; logging it clears the flag.
  p.visits = Array.isArray(p.visits) ? p.visits : [];
  if ('goBack' in patch) {
    if (!patch.goBack) {
      if (clearGoBack(p, by)) changed.push('goBack');
    } else if (typeof patch.goBack === 'object') {
      const people = Array.from(new Set((Array.isArray(patch.goBack.by) ? patch.goBack.by : [])
        .map(u => String(u).toUpperCase()).filter(u => users.includes(u))));
      const due = patch.goBack.due ? String(patch.goBack.due) : null;
      if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) return 'GO BACK date must be a date';
      const note = cleanText(patch.goBack.note, 300);
      const kind = FLAG_KINDS.includes(patch.goBack.kind) ? patch.goBack.kind : 'back';
      const label = kind === 'first' ? 'TO VISIT' : 'GO BACK';
      const was = p.goBack;
      // The people on the flag are who see it on their To-visit tab.
      p.goBack = { kind, by: people, due, note, setBy: by, setAt: new Date().toISOString() };
      const [y, mo, d] = String(due || '').split('-');
      addHistory(p, by, (was ? label + ' updated' : 'Flagged ' + label) + (people.length ? ' for ' + people.join(', ') : '') +
        (due ? ' by ' + Number(mo) + '/' + Number(d) + '/' + y : '') + (note ? ' — ' + note : ''));
      changed.push('goBack');
    }
  }
  if ('markVisited' in patch) {
    const who = String(patch.markVisited || '').toUpperCase();
    if (!users.includes(who)) return 'Unknown person';
    p.visits.push({ id: newId(), by: who, date: todayISO(), note: '', loggedBy: by, at: new Date().toISOString() });
    addHistory(p, by, `Visit logged: ${who} on ${shortDate()}`);
    clearGoBack(p, by, 'visit logged');
    changed.push('visits');
  }
  if (patch.addVisit && typeof patch.addVisit === 'object') {
    const who = String(patch.addVisit.by || by).toUpperCase();
    if (!users.includes(who)) return 'Pick who visited';
    const date = patch.addVisit.date ? String(patch.addVisit.date) : todayISO();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'Visit date must be a date';
    const note = cleanText(patch.addVisit.note, 500);
    p.visits.push({ id: newId(), by: who, date, note, loggedBy: by, at: new Date().toISOString() });
    const [y, mo, d] = date.split('-');
    addHistory(p, by, `Visit logged: ${who} on ${Number(mo)}/${Number(d)}/${y}${note ? ` — ${note}` : ''}`);
    clearGoBack(p, by, 'visit logged');
    changed.push('visits');
  }
  if (patch.removeVisit) {
    const v = p.visits.find(x => x.id === String(patch.removeVisit));
    if (v) {
      p.visits = p.visits.filter(x => x !== v);
      const [vy, vm, vd] = String(v.date || '').split('-');
      addHistory(p, by, `Removed visit: ${v.by || '?'}${v.date ? ` on ${Number(vm)}/${Number(vd)}/${vy}` : ''}`);
      changed.push('visits');
    }
  }
  // REO reach-out log: every email / call to the plaintiff, stamped with who logged it.
  p.reachOuts = Array.isArray(p.reachOuts) ? p.reachOuts : [];
  if (patch.addReachOut && typeof patch.addReachOut === 'object') {
    const r = patch.addReachOut;
    const method = REACH_METHODS.includes(r.method) ? r.method : null;
    if (!method) return 'Pick how you reached out';
    const who = String(r.by || by).toUpperCase();
    if (!users.includes(who)) return 'Pick who reached out';
    const date = r.date ? String(r.date) : todayISO();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'Reach-out date must be a date';
    // contactId: the saved contact it was with (ctx.contacts), so it shows on their page too.
    const contactId = r.contactId && ctx.contacts && ctx.contacts[r.contactId] ? String(r.contactId) : null;
    const whoText = cleanText(r.who, 200) || (contactId ? ctx.contacts[contactId].name : '');
    const entry = { id: newId(), date, method, by: who, who: whoText, contactId, note: cleanText(r.note, 3000), loggedBy: by, at: new Date().toISOString() };
    p.reachOuts.push(entry);
    const [y, mo, d] = date.split('-');
    addHistory(p, by, `${method} logged: ${who} on ${Number(mo)}/${Number(d)}/${y}${entry.who ? ` to ${entry.who}` : ''}`);
    changed.push('reachOuts');
  }
  if (patch.removeReachOut) {
    const r = p.reachOuts.find(x => x.id === String(patch.removeReachOut));
    if (r) {
      if (r.loggedBy !== by && r.by !== by && !ctx.reviewer) return 'You can only remove your own reach-outs';
      p.reachOuts = p.reachOuts.filter(x => x !== r);
      addHistory(p, by, `Removed ${r.method} on ${r.date}`);
      changed.push('reachOuts');
    }
  }
  // Saved contacts (plaintiff, servicer, attorney) linked to this property.
  p.contactIds = Array.isArray(p.contactIds) ? p.contactIds : [];
  if (patch.linkContact) {
    const id = String(patch.linkContact);
    const c = ctx.contacts && ctx.contacts[id];
    if (!c) return 'That contact was deleted';
    if (!p.contactIds.includes(id)) {
      p.contactIds.push(id);
      addHistory(p, by, `Linked contact ${c.name}${c.org ? ` (${c.org})` : ''}`);
      changed.push('contactIds');
    }
  }
  if (patch.unlinkContact) {
    const id = String(patch.unlinkContact);
    if (p.contactIds.includes(id)) {
      p.contactIds = p.contactIds.filter(x => x !== id);
      const c = ctx.contacts && ctx.contacts[id];
      addHistory(p, by, `Unlinked contact ${c ? c.name : ''}`.trim());
      changed.push('contactIds');
    }
  }
  for (const field of DATE_FIELDS) {
    if (!(field in patch)) continue;
    const v = patch[field] ? String(patch[field]).trim() : '';
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return 'That must be a date';
    if ((p[field] || '') !== v) { p[field] = v; changed.push(field); }
  }
  if (patch.custom && typeof patch.custom === 'object') {
    for (const [colId, value] of Object.entries(patch.custom)) {
      const col = (ctx.columns || []).find(c => c.custom && c.id === colId);
      if (!col) return 'That column was deleted';
      const r = cleanCustomValue(col, value, users);
      if (r.error) return r.error;
      if (r.clear) delete p.custom[colId]; else p.custom[colId] = r.value;
      changed.push('custom');
    }
  }
  for (const [field, max] of Object.entries(TEXT_FIELDS)) {
    if (!(field in patch) || field === 'passReason') continue;
    const v = cleanText(patch[field], max);
    if (field === 'address' && !v) return 'Address cannot be empty';
    if (p[field] !== v) { p[field] = v; changed.push(field); }
  }
  for (const field of NUMBER_FIELDS) {
    if (!(field in patch)) continue;
    const v = cleanNumber(patch[field]);
    if (v === undefined) return `${field} must be a number`;
    if (p[field] !== v) { p[field] = v; changed.push(field); }
  }
  if ('sellingPctOverride' in patch) {
    const v = cleanPct(patch.sellingPctOverride);
    if (v === undefined) return 'Selling cost must be a percent between 0 and 50';
    if (p.sellingPctOverride !== v) { p.sellingPctOverride = v; changed.push('sellingPctOverride'); }
  }
  if ('caseLink' in patch) {
    const v = patch.caseLink === null || patch.caseLink === '' ? null : cleanText(patch.caseLink, 40);
    if (p.caseLink !== v) { p.caseLink = v; changed.push('caseLink'); }
  }
  if ('passReason' in patch && !('pursue' in patch) && !('stage' in patch)) {
    p.passReason = cleanText(patch.passReason, TEXT_FIELDS.passReason);
    changed.push('passReason');
  }

  // Pursue? = No sends the property to Pass; switching a passed property back
  // to Yes/Maybe returns it to the table it came from.
  if ('pursue' in patch) {
    const v = PURSUE_VALUES.includes(patch.pursue) ? patch.pursue : null;
    if (v === null) return 'Pursue? must be Yes, Maybe or No';
    if (v !== p.pursue) {
      if (v === 'No') {
        moveToStage(p, 'pass', by, patch.passReason);
      } else {
        const wasPassed = p.stage === 'pass';
        p.pursue = v;
        if (wasPassed) moveToStage(p, p.prevStage && p.prevStage !== 'pass' ? p.prevStage : 'review', by);
        p.pursue = v;
        addHistory(p, by, `Pursue? set to ${v || 'blank'}`);
      }
      changed.push('pursue');
    }
  }
  if ('stage' in patch && patch.stage !== p.stage) {
    if (!STAGES.includes(patch.stage)) return 'Unknown table';
    moveToStage(p, patch.stage, by, patch.passReason);
    changed.push('stage');
  }
  if (gate.autoSign) {
    p.signedOffBy = by;
    p.signedOffAt = new Date().toISOString();
    addHistory(p, by, `Signed off (moving it to ${STAGE_NAMES[p.stage]})`);
  }
  if (changed.length) p.updatedAt = new Date().toISOString();
  return null;
}

// Tables a property can only enter once GC or BC has signed it off (everything past To Review).
const SIGNOFF_STAGES = ['pursue', 'track', 'pass', 'uc'];
function signOffGate(p, target, by, ctx = {}) {
  if (!target || !SIGNOFF_STAGES.includes(target) || p.signedOffAt) return {};
  const signers = ctx.signers || [];
  if (signers.includes(by)) return { autoSign: true };
  return { error: `${STAGE_NAMES[target] || target} needs a sign-off from ${signers.join(' or ') || 'a reviewer'} first` };
}

// --- Manual (dragged) row order ---------------------------------------------
// Same order the page shows: dragged rows by rank, then never-dragged rows,
// newest logged first.
function manualCompare(a, b) {
  const ra = typeof a.rank === 'number', rb = typeof b.rank === 'number';
  if (ra && rb && a.rank !== b.rank) return a.rank - b.rank;
  if (ra !== rb) return ra ? -1 : 1;
  const t = x => Date.parse(x.loggedAt || x.createdAt || '') || 0;
  return t(b) - t(a);
}
// Rank for a property being added at the bottom. Rows without a saved position
// first get one matching the order everyone sees now, so nothing visibly moves.
function nextBottomRank(properties) {
  const all = Object.values(properties || {});
  if (all.some(p => typeof p.rank !== 'number')) {
    all.slice().sort(manualCompare).forEach((p, i) => { p.rank = i; });
  }
  return all.reduce((m, p) => Math.max(m, p.rank), -1) + 1;
}

// --- Court case linking -----------------------------------------------------

// Picks the Camden pipeline case for a property address: same street, preferring
// a case whose town shares a word with the address, then open cases, then newest.
function buildCaseMatcher(cases) {
  const byStreet = new Map();
  for (const c of cases || []) {
    if (!c.propertyAddress) continue;
    const key = streetKey(c.propertyAddress);
    if (!key) continue;
    if (!byStreet.has(key)) byStreet.set(key, []);
    byStreet.get(key).push(c);
  }
  const byId = new Map((cases || []).map(c => [String(c.instrumentNumber), c]));
  return function match(p) {
    if (p.caseLink === 'none') return null;
    if (p.caseLink) return byId.get(String(p.caseLink)) || null;
    const list = byStreet.get(streetKey(p.address));
    if (!list || !list.length) return null;
    const words = cityWords(p.address);
    const score = c => {
      const town = String(c.town || '').toUpperCase().split(/[^A-Z]+/);
      const townHit = town.some(w => words.has(w)) ? 4 : 0;
      const open = String(c.courtStatus || '').toUpperCase() === 'OPEN' ? 2 : 0;
      return townHit + open;
    };
    return list.slice().sort((a, b) =>
      (score(b) - score(a)) || String(b.filingDateISO || '').localeCompare(String(a.filingDateISO || ''))
    )[0];
  };
}

function courtSummary(c, auto) {
  if (!c) return null;
  const actions = Array.isArray(c.courtCaseActions) ? c.courtCaseActions : [];
  const last = actions.length ? actions[actions.length - 1] : null;
  return {
    instrumentNumber: c.instrumentNumber,
    auto,
    docket: c.courtDocketNumber || '',
    status: c.courtStatus || '',
    plaintiff: c.primaryPlaintiff || '',
    plaintiffType: c.plaintiffType || '',
    defendant: c.primaryDefendant || '',
    town: c.town || '',
    filingDate: c.filingDate || '',
    caseAddress: c.propertyAddress || '',
    latestActionDate: String(c.courtLatestActionDate || (last && (last.filedDate || last.entryDate)) || '').trim(),
    latestActionText: c.courtLatestActionText || '',
    actionCount: c.courtCaseActionCount || actions.length || 0,
    history: actions.slice(-40).reverse().map(a => ({
      date: String((a && (a.filedDate || a.entryDate)) || '').trim(),
      text: String((a && a.docketText) || '').trim()
    })).filter(a => a.text),
    actionChanged: !!c.courtActionChanged
  };
}

// --- Sheriff sale detection ----------------------------------------------------
// The nightly CivilView scrape (Sheriff Sales tab) lists Camden sales with a sale
// date and the upset amount. A log property matches a listing by docket number, or
// by street address in the same town.

// "F-011083-25", "SWCF01108325", "F01108325" -> "11083-25"
function docketKey(docket) {
  const m = String(docket || '').toUpperCase().replace(/\s+/g, '').match(/F-?0*(\d+?)-?(\d{2})$/);
  return m ? `${m[1]}-${m[2]}` : '';
}
// CivilView addresses carry extras: "1 BRANTLEY WAYMAILING ADDRESS: 1 BRANTLEY WAY ..."
function cleanListingStreet(address) {
  return String(address || '').toUpperCase()
    .split(/\s*(?:WITH A MAILING|MAILING ADDRESS|A\/K\/A|AKA|F\/K\/A|FKA)\b/)[0]
    .replace(/(\D)MAILING.*$/, '$1');
}

// Listings of one county only (Camden unless another is named).
function buildSheriffMatcher(listings, county = 'camden') {
  const camden = (listings || []).filter(l => String(l.county || '').toLowerCase() === String(county).toLowerCase());
  const byDocket = new Map();
  const byStreet = new Map();
  for (const l of camden) {
    const dk = docketKey(l.courtCase);
    if (dk) byDocket.set(dk, l);
    const sk = streetKey(cleanListingStreet(l.address));
    if (sk) { if (!byStreet.has(sk)) byStreet.set(sk, []); byStreet.get(sk).push(l); }
  }
  return function match(p, courtDocket) {
    for (const d of [p.docket, courtDocket]) {
      const hit = byDocket.get(docketKey(d));
      if (hit) return { listing: hit, by: 'docket' };
    }
    const list = byStreet.get(streetKey(p.address));
    if (!list) return null;
    const words = cityWords(p.address);
    const hit = list.find(l => {
      if (!words.size) return true;
      const town = `${l.city || ''} ${l.township || ''}`.toUpperCase().split(/[^A-Z]+/);
      return town.some(w => words.has(w));
    });
    return hit ? { listing: hit, by: 'address' } : null;
  };
}

// Copies a matched listing's sale date and upset onto the property. Only writes
// when the listing changed since the last sync, so a hand-typed value stays until
// CivilView says something new. Returns true when the property changed.
function syncSheriffListing(p, found) {
  const l = found.listing;
  const upset = Number(l.debtAmount) > 0 ? Math.round(Number(l.debtAmount) * 100) / 100 : null;
  const next = {
    saleDate: String(l.salesDate || '').trim(),
    upset,
    status: String(l.status || '').trim(),
    sheriffNumber: l.sheriffNumber || '',
    url: l.detailUrl || '',
    matchedBy: found.by,
    // Set when the sale has left the open list (see scrapers/sheriff-outcomes.js).
    outcome: l.outcome || '',
    outcomeLabel: l.outcomeLabel || '',
    outcomeDate: l.outcomeDate || '',
    // For the Sheriff Sale / REO tables: who the plaintiff is and their attorney.
    plaintiff: String(l.plaintiff || '').trim(),
    attorney: String(l.attorney || '').trim(),
    attorneyPhone: String(l.attorneyPhone || '').trim(),
    parcel: String(l.parcelNumber || '').trim()   // "LOT 34, BLOCK 853": finds the parcel for the value estimate
  };
  const prev = p.sheriffAuto || {};
  const same = prev.saleDate === next.saleDate && prev.upset === next.upset && prev.status === next.status
    && prev.url === next.url && prev.matchedBy === next.matchedBy
    && (prev.outcome || '') === next.outcome && (prev.outcomeLabel || '') === next.outcomeLabel
    && (prev.outcomeDate || '') === next.outcomeDate
    && (prev.plaintiff || '') === next.plaintiff && (prev.attorney || '') === next.attorney
    && (prev.attorneyPhone || '') === next.attorneyPhone && (prev.parcel || '') === next.parcel;
  if (same) return false;

  const firstTime = !prev.saleDate && prev.upset == null;
  const dateChanged = prev.saleDate !== next.saleDate;
  if (next.saleDate && (firstTime || dateChanged)) p.sheriffSaleDate = next.saleDate;
  if (upset != null && (firstTime || prev.upset !== upset)) p.upsetPrice = upset;
  p.sheriffAuto = { ...next, syncedAt: new Date().toISOString() };

  const upsetText = upset != null ? `, upset $${Math.round(upset).toLocaleString()}` : '';
  if (next.outcome && (prev.outcome || '') !== next.outcome) addHistory(p, 'Sheriff Sales', `Off the sheriff sale list: ${next.outcomeLabel}${next.outcomeDate ? ` on ${next.outcomeDate}` : ''}${next.status ? ` (CivilView: ${next.status})` : ''}`);
  else if (!next.outcome && prev.outcome) addHistory(p, 'Sheriff Sales', `Back on the sheriff sale list: ${next.saleDate || 'date TBD'}`);
  else if (firstTime) addHistory(p, 'Sheriff Sales', `Sheriff sale detected: ${next.saleDate || 'date TBD'}${upsetText} (${next.status || 'listed'})`);
  else if (dateChanged) addHistory(p, 'Sheriff Sales', `Sheriff sale moved to ${next.saleDate}${next.status ? ` (${next.status})` : ''}`);
  else if (prev.upset !== upset) addHistory(p, 'Sheriff Sales', `Upset changed to $${Math.round(upset || 0).toLocaleString()}`);
  else if (prev.status !== next.status) addHistory(p, 'Sheriff Sales', `Sheriff sale status: ${next.status}`);
  p.updatedAt = new Date().toISOString();
  return true;
}

module.exports = {
  buildSheriffMatcher, syncSheriffListing, docketKey, cleanListingStreet, migrateVisits,
  SIGNOFF_STAGES, signOffGate, migrateGoBack, goBackFromText, nextBottomRank,
  STAGES, STAGE_NAMES, STAGE_LAYOUTS, PURSUE_VALUES, REACH_METHODS, CONTACT_ROLES, cleanContact, JsonStore, DEFAULT_SETTINGS, CUSTOM_TYPES, MAX_CUSTOM_COLUMNS, normalizeColumns,
  CamdenLogStore, blankProperty, applyPatch, moveToStage, addHistory,
  cleanText, cleanNumber, cleanPct, streetKey, buildCaseMatcher, courtSummary, newId
};
