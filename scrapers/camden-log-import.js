// Reads the team's old Excel workbook (Camden County Contact List.xlsx) into
// Camden County Log properties. Columns are found by their header text, so a
// moved column still imports. Formula cells import their last calculated value.

const ExcelJS = require('exceljs');
const { blankProperty, cleanNumber, streetKey, newId, migrateVisits, migrateGoBack } = require('./camden-log');

// Workbook tab -> log table. Earlier tabs win when the same address is on two tabs.
const SHEETS = [
  ['UC', 'uc'],
  ['Priority', 'pursue'],
  ['Sheriff Sale Track', 'track'],
  ['Camden Search Log', 'log'],
  ['Not Pursuing', 'pass']
];

const TEAM = ['GC', 'BC', 'GL'];

function plain(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  if (typeof value === 'object') {
    if ('result' in value) return plain(value.result);
    if (value.formula || value.sharedFormula) return null; // formula with no saved result
    if (value.richText) return value.richText.map(t => t.text).join('');
    if (value.hyperlink) return value.text && typeof value.text === 'object' ? plain(value.text) : (value.text || value.hyperlink);
    if (value.error) return null;
    return null;
  }
  return value;
}
function hyperlinkOf(value) {
  return value && typeof value === 'object' && value.hyperlink ? String(value.hyperlink) : '';
}
function text(value) {
  const v = plain(value);
  if (v === null) return '';
  if (v instanceof Date) return fmtDate(v);
  return String(v).replace(/\r\n/g, '\n').trim();
}
function fmtDate(d) {
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`;
}
function isoDay(d) {
  return d.toISOString().slice(0, 10) + 'T12:00:00.000Z';
}

// "10/24 GL", "GC 4/24/26", "9/30/2026 GL" -> { by, at }. Anything with other words
// ("no update as of 11/6/26") is a note, not a log stamp.
function parseStamp(value, defaultBy) {
  const v = plain(value);
  if (v === null || v === '') return { by: null, at: null, note: '' };
  if (v instanceof Date) return { by: defaultBy, at: isoDay(v), note: '' };
  const s = String(v).trim();
  const initials = (s.toUpperCase().match(/\b(GC|BC|GL)\b/) || [])[1] || null;
  const rest = s.toUpperCase().replace(/\b(GC|BC|GL)\b/g, '').replace(/[\d/\-.\s]/g, '');
  const m = s.match(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/);
  if (rest.length || !m) return { by: initials, at: null, note: s };
  let year = m[3] ? Number(m[3]) : 2026;
  if (year < 100) year += 2000;
  const d = new Date(Date.UTC(year, Number(m[1]) - 1, Number(m[2]), 12));
  return { by: initials || defaultBy, at: Number.isNaN(d.getTime()) ? null : d.toISOString(), note: '' };
}

const HEADER_FIELDS = [
  [/sign\s*off/i, 'signOff'],
  [/logged/i, 'logged'],
  [/time\s*sens/i, 'timeSensitivity'],
  [/^address$/i, 'address'],
  [/worst/i, 'worstCaseDebt'],
  [/^debt$/i, 'debt'],
  [/zestimate/i, 'zestimate'],
  [/pursue/i, 'pursue'],
  [/tax or mortgage/i, 'lienType'],
  [/onedrive/i, 'oneDriveLink'],
  [/visit date/i, 'visitDate'],
  [/visit notes/i, 'visitNotes'],
  [/^comments$/i, 'comments'],
  [/reno/i, 'renoOverride'],
  [/offer/i, 'offerNet'],
  [/sheriff sale/i, 'sheriffSaleDate'],
  [/^upset/i, 'upsetPrice'],
  [/^status$/i, 'status']
];

function headerMap(ws) {
  const map = {};
  ws.getRow(1).eachCell({ includeEmpty: false }, (cell, col) => {
    const h = text(cell.value).replace(/\s+/g, ' ');
    for (const [re, field] of HEADER_FIELDS) {
      if (re.test(h) && !(field in map)) { map[field] = col; break; }
    }
  });
  return map;
}

async function importWorkbook(buffer, { existing = [], importedBy = 'Imported' } = {}) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);

  const seen = new Set(existing.map(p => streetKey(p.address)).filter(Boolean));
  const added = [];
  const skipped = [];
  const now = new Date().toISOString();

  for (const [sheetName, stage] of SHEETS) {
    const ws = wb.getWorksheet(sheetName);
    if (!ws) continue;
    const cols = headerMap(ws);
    if (!cols.address) continue;
    // An unlabeled column right after Total Sale holds sheriff sale dates on some tabs.
    if (!cols.sheriffSaleDate && ws.getRow(1).getCell(19).value == null) cols.sheriffSaleDate = 19;

    ws.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const cell = field => (cols[field] ? row.getCell(cols[field]).value : null);
      const address = text(cell('address')).replace(/\s*\n\s*/g, ', ');
      if (!address) return;
      if (!/^\d/.test(address)) {
        skipped.push({ sheet: sheetName, row: rowNumber, address, why: 'not an address' });
        return;
      }
      const key = streetKey(address);
      if (seen.has(key)) {
        skipped.push({ sheet: sheetName, row: rowNumber, address, why: 'already in the log' });
        return;
      }
      seen.add(key);

      const pursueRaw = text(cell('pursue')).toLowerCase();
      const pursue = pursueRaw.startsWith('y') ? 'Yes' : pursueRaw.startsWith('m') ? 'Maybe' : pursueRaw.startsWith('n') ? 'No' : '';
      const finalStage = pursue === 'No' || stage === 'pass' ? 'pass' : stage;
      const num = field => {
        const v = cleanNumber(plain(cell(field)));
        return v === undefined ? null : v;
      };

      const logged = parseStamp(cell('logged'), null);
      const signed = parseStamp(cell('signOff'), 'GC');
      const p = blankProperty({
        stage: finalStage,
        address,
        timeSensitivity: text(cell('timeSensitivity')),
        debt: num('debt'),
        zestimate: num('zestimate'),
        worstCaseDebt: num('worstCaseDebt'),
        renoOverride: num('renoOverride'),
        offerNet: num('offerNet'),
        upsetPrice: num('upsetPrice'),
        lienType: text(cell('lienType')),
        pursue: finalStage === 'pass' ? 'No' : pursue,
        oneDriveLink: hyperlinkOf(cell('oneDriveLink')),
        visitDate: text(cell('visitDate')),
        sheriffSaleDate: text(cell('sheriffSaleDate')),
        loggedBy: TEAM.includes(logged.by) ? logged.by : null,
        loggedAt: logged.at,
        signedOffBy: signed.at && TEAM.includes(signed.by) ? signed.by : null,
        signedOffAt: signed.at && TEAM.includes(signed.by) ? signed.at : null,
        passReason: finalStage === 'pass' ? text(cell('comments')).split('\n')[0].slice(0, 300) : '',
        passedBy: null,
        passedAt: finalStage === 'pass' ? now : null,
        prevStage: finalStage === 'pass' && stage !== 'pass' ? stage : null,
        importedFrom: `${sheetName} row ${rowNumber}`
      });
      // "BC 10.25" in the Visit Date column becomes a proper visit entry.
      delete p.visits;
      migrateVisits(p);

      const notes = [
        ['Visit notes', text(cell('visitNotes'))],
        ['Comments', text(cell('comments'))],
        ['Status', text(cell('status'))],
        ['Logged date note', logged.note],
        ['Sign-off note', signed.at ? '' : signed.note]
      ];
      for (const [label, body] of notes) {
        if (!body) continue;
        p.comments.push({ id: newId(), author: importedBy, at: now, text: `${label} (from Excel): ${body}`, parentId: null });
      }
      p.history.push({ at: now, by: importedBy, text: `Imported from the Excel "${sheetName}" tab` });
      // "[GO BACK]" in Visit Notes becomes the red GO BACK flag.
      if (finalStage !== 'pass') { delete p.goBack; migrateGoBack(p); } else p.goBack = null;
      added.push(p);
    });
  }
  return { added, skipped };
}

module.exports = { importWorkbook };
