// Philadelphia open mortgages and their dollar amounts.
//
// The complaint amount covers only the mortgage being foreclosed. This module
// finds every mortgage the current owner signed and still owes, and reads each
// one's original amount from the recorded document:
//
//   1. City open data (phl.carto.com rtt_summary) lists every recorded deed and
//      mortgage by OPA number. The owner's mortgages are the ones recorded on or
//      after the last deed that moved the house to a new family (a deed between
//      relatives, e.g. adding a spouse, doesn't wipe earlier mortgages).
//      The city data has no mortgage amounts.
//   2. The Department of Records site (epayss.phila-records.com) shows each
//      mortgage's Related Documents: satisfactions/releases (paid off),
//      assignments (who holds it now) and modifications.
//   3. For each mortgage still open, the free unofficial copy of the document is
//      downloaded and page 1 read by OCR (tesseract.js) for the principal amount.
//      An amount counts as confirmed when the written-out words agree with the
//      digits; digits found next to "principal sum" etc. without readable words
//      are kept as "read" (shown with a ? to check against the document).
//
// Steps 2 and 3 need the Records site, whose disclaimer is behind a Google
// reCAPTCHA and which turns automated browsers away. They come from the
// Philadelphia Records Lookup script running in a person's own browser, after
// they have passed the captcha themselves; the server only reads what it is
// handed (applyRelated, applyCopy).
//
// Results are kept in data/philadelphia-mortgages.json:
//   parcels[opa] = { checkedAt, ownerSince, deedDoc, deedFound, mortgageDocs: [docId] }
//   docs[docId]  = { date, borrowers, lender, related: [...], relatedAt, status,
//                    amount, amountKind, confidence, ocrAt, ocrPage, brtMismatch,
//                    manualAmount, error }

const fs = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const { carto, sqlQuote, namesMatch } = require('./philly-pipeline');

const RECORDS = 'https://epayss.phila-records.com';
const RELATED_REFRESH_DAYS = 30;   // re-check open mortgages for a payoff this often
const PARCEL_REFRESH_DAYS = 7;     // re-read city recordings for new mortgages this often

const DEED_TYPES = ['DEED', "SHERIFF'S DEED", 'DEED LAND BANK', 'DEED - DECEASED ', 'DEED - DECEASED', 'DEED OF CONDEMNATION',
  'DEED RTT - OTHER', 'DEED - ADVERSE POSSESSION', 'MISCELLANEOUS DEED TAXABLE'];

const isoDay = d => (d ? String(d).slice(0, 10) : '');

function freeCopyUrl(doc) { return `${RECORDS}/web/document/servepdf/DEGRADED-DOCC${doc}.1.pdf/${doc}.pdf?index=1`; }
function documentUrl(doc) { return `${RECORDS}/web/document/DOCC${doc}`; }

// ---------------------------------------------------------------- Records site

const decodeHtml = s => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

// The Related Documents panel of a document: [{ type, date (YYYY-MM-DD), doc, from: [], to: [] }].
function parseRelated(html) {
  const out = [];
  const rows = String(html).split(/<div class="ss-row related-table-row/).slice(1);
  for (const row of rows) {
    const cell = cls => { const m = row.match(new RegExp(`class="${cls}[^"]*"[^>]*>([\\s\\S]*?)</td>`)); return m ? decodeHtml(m[1]) : ''; };
    const d = cell('related-doc-recording-date').match(/(\d{2})\/(\d{2})\/(\d{4})/);
    const names = [...row.matchAll(/<div style="width:50%[^>]*>([\s\S]*?)<\/div>/g)]
      .map(m => m[1].split(/<br\s*\/?>/).map(decodeHtml).filter(Boolean));
    out.push({
      type: cell('related-doc-type'),
      date: d ? `${d[3]}-${d[1]}-${d[2]}` : '',
      doc: cell('related-doc-external-id').replace(/\D/g, ''),
      from: names[0] || [],
      to: names[1] || []
    });
  }
  return out;
}

// ---------------------------------------------------------------- PDF page image

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(width, height, bits, colorType, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bits; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}
// A one-strip fax TIFF around CCITT data straight from the PDF.
function faxTiff(width, height, data, compression, t4Options, photometric) {
  const entries = [[256, 4, width], [257, 4, height], [258, 3, 1], [259, 3, compression], [262, 3, photometric], [273, 4, 0], [277, 3, 1], [278, 4, height], [279, 4, data.length]];
  if (compression === 3) entries.push([292, 4, t4Options]);
  entries.sort((a, b) => a[0] - b[0]);
  const dataOff = 8 + 2 + entries.length * 12 + 4;
  const b = Buffer.alloc(dataOff + data.length);
  b.write('II', 0); b.writeUInt16LE(42, 2); b.writeUInt32LE(8, 4);
  b.writeUInt16LE(entries.length, 8);
  entries.forEach(([tag, type, val], i) => {
    const o = 10 + i * 12;
    b.writeUInt16LE(tag, o); b.writeUInt16LE(type, o + 2); b.writeUInt32LE(1, o + 4);
    if (tag === 273) val = dataOff;
    if (type === 3) b.writeUInt16LE(val, o + 8); else b.writeUInt32LE(val, o + 8);
  });
  data.copy(b, dataOff);
  return b;
}

// The scanned image of a PDF page as a PNG/TIFF/JPEG buffer tesseract can read
// (the recorded documents are one scanned image per page), or null.
async function pageImage(pdfBytes, pageIndex) {
  const { PDFDocument, PDFName, PDFDict, PDFArray, PDFNumber, PDFRawStream } = require('pdf-lib');
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true, updateMetadata: false });
  const pages = doc.getPages();
  if (pageIndex >= pages.length) return { image: null, pageCount: pages.length };
  const ctx = doc.context;
  const num = (d, k, dflt) => { const v = d && d.lookup(PDFName.of(k)); return v instanceof PDFNumber ? v.asNumber() : dflt; };
  const name = (d, k) => { const v = d && d.lookup(PDFName.of(k)); return v ? String(v).replace(/^\//, '') : ''; };
  let resources = pages[pageIndex].node.Resources();
  for (let node = pages[pageIndex].node; !resources && node; node = node.Parent && node.Parent()) resources = node.Resources && node.Resources();
  // Collect image streams, looking one level into form XObjects; keep the biggest.
  const images = [];
  const scan = (res, depth) => {
    const xo = res && res.lookup(PDFName.of('XObject'), PDFDict);
    if (!xo) return;
    for (const [, ref] of xo.entries()) {
      const s = ctx.lookup(ref);
      if (!(s instanceof PDFRawStream)) continue;
      const sub = name(s.dict, 'Subtype');
      if (sub === 'Image') images.push(s);
      else if (sub === 'Form' && depth < 2) scan(s.dict.lookup(PDFName.of('Resources'), PDFDict), depth + 1);
    }
  };
  scan(resources, 0);
  if (!images.length) return { image: null, pageCount: pages.length, why: 'no image on the page' };
  images.sort((a, b) => num(b.dict, 'Width', 0) * num(b.dict, 'Height', 0) - num(a.dict, 'Width', 0) * num(a.dict, 'Height', 0));
  const s = images[0];
  const d = s.dict;
  const w = num(d, 'Width', 0), h = num(d, 'Height', 0);
  let filter = d.lookup(PDFName.of('Filter'));
  let parms = d.lookup(PDFName.of('DecodeParms'));
  if (filter instanceof PDFArray) { if (filter.size() !== 1) return { image: null, pageCount: pages.length, why: 'chained filters' }; filter = filter.lookup(0); parms = parms instanceof PDFArray ? parms.lookup(0) : parms; }
  filter = filter ? String(filter).replace(/^\//, '') : '';
  parms = parms instanceof PDFDict ? parms : null;
  const data = Buffer.from(s.contents);
  const bpc = num(d, 'BitsPerComponent', 1);
  const cs = name(d, 'ColorSpace');
  const colors = cs === 'DeviceRGB' ? 3 : 1;
  let image = null;
  if (filter === 'DCTDecode') image = data;
  else if (filter === 'CCITTFaxDecode') {
    const k = num(parms, 'K', 0);
    const blackIs1 = parms && String(parms.lookup(PDFName.of('BlackIs1'))) === 'true';
    const cols = num(parms, 'Columns', 1728) || w;
    const rows = num(parms, 'Rows', 0) || h;
    image = faxTiff(cols, rows, data, k < 0 ? 4 : 3, k > 0 ? 1 : 0, blackIs1 ? 0 : 1);
  } else if (filter === 'FlateDecode' && (bpc === 1 || bpc === 8) && (colors === 1 || colors === 3)) {
    const pred = num(parms, 'Predictor', 1);
    if (pred >= 10) image = png(w, h, bpc, colors === 3 ? 2 : 0, data);
    else {
      const rawBytes = zlib.inflateSync(data);
      const rowLen = Math.ceil(w * colors * bpc / 8);
      const out = Buffer.alloc((rowLen + 1) * h);
      for (let y = 0; y < h; y++) rawBytes.copy(out, y * (rowLen + 1) + 1, y * rowLen, (y + 1) * rowLen);
      image = png(w, h, bpc, colors === 3 ? 2 : 0, zlib.deflateSync(out));
    }
  }
  return { image, pageCount: pages.length, why: image ? '' : `unsupported image (${filter || 'none'}, ${bpc}-bit ${cs})` };
}

// ---------------------------------------------------------------- reading the amount

const WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  hundred: 100, thousand: 1000, million: 1000000
};
function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}
function numberWord(token) {
  const t = token.toLowerCase();
  if (WORDS[t] != null) return WORDS[t];
  if (t.length < 4) return null;
  let best = null, bestD = 99;
  for (const w of Object.keys(WORDS)) {
    if (Math.abs(w.length - t.length) > 1) continue;
    const dd = editDistance(t, w);
    if (dd < bestD) { bestD = dd; best = w; }
  }
  return bestD <= (t.length >= 7 ? 2 : 1) ? WORDS[best] : null;
}
// "Forty-Eight Thousand, Nine Hundred Twenty-Six" -> { total: 48926, thousands: 48, millions: 0 }.
// Misread words are skipped, so the parts that were read can still be compared.
const CONNECTORS = /^(and|dollars?|no|cents?|u|s|us|ths)$/i;
function wordsValue(text) {
  let total = 0, current = 0, thousands = null, millions = null, seen = 0;
  // clean: every word from the first number word on is spelled exactly, with only
  // "and", "dollars", "no" and the like in between.
  let clean = true;
  for (const tok of String(text).split(/[^A-Za-z]+/).filter(Boolean)) {
    const v = numberWord(tok);
    if (v == null) { if (seen && tok.length > 1 && !CONNECTORS.test(tok)) clean = false; continue; }
    if (WORDS[tok.toLowerCase()] == null) clean = false;
    seen++;
    if (v === 100) current = (current || 1) * 100;
    else if (v === 1000) { thousands = current; total += current * 1000; current = 0; }
    else if (v === 1000000) { millions = current; total += current * 1000000; current = 0; }
    else current += v;
  }
  return seen ? { total: total + current, thousands, millions, clean, seen } : null;
}

const ANCHORS = [
  /principal\s+(?:sum|amount|balance|indebtedness)/ig, /not\s+to\s+exceed/ig, /maximum\s+(?:principal|amount)/ig,
  /(?:borrower|mortgagor)s?\s+(?:owes|is\s+indebted)/ig, /indebted/ig, /\bsum\s+of\b/ig, /amount\s+of\b/ig, /owes\b/ig,
  // The standard form's "The Note states that Borrower owes Lender ... Dollars (U.S. $...)".
  /note\s+states/ig, /dollars\s*\(\s*u\.?\s*s/ig
];
// Money written like 48,926.00 / $6,500.00 / 125000.00, with OCR slips allowed in the separators.
const MONEY = /(?:\$|\bS|\b)\s?(\d{1,3}(?:[,.]\s?\d{3})+(?:[.,]\s?\d{2})?|\d{4,8}[.,]\d{2})(?!\d)/g;
const CREDIT_LINE = /at\s+any\s+one\s+time|credit\s+limit|line\s+of\s+credit|balance\s+of\s+advances|maximum\s+(?:principal|amount)|not\s+to\s+exceed/i;
const NOT_PRINCIPAL = /(fee|tax|paid|consideration|receipt|rec(?:ording)?\.?|transfer|stamp)\W{0,12}$/i;

function parseMoney(s) {
  const t = s.replace(/\s/g, '');
  const m = t.match(/^(.*?)(?:[.,](\d{2}))?$/);
  const whole = Number(m[1].replace(/[.,]/g, ''));
  return Number.isFinite(whole) ? whole + (m[2] ? Number(m[2]) / 100 : 0) : NaN;
}

// The principal amount on an OCR'd page, or null.
// Returns { amount, kind: 'principal'|'up to', confidence: 'confirmed'|'read', text }.
function findAmount(rawText) {
  const text = String(rawText || '').replace(/\s+/g, ' ');
  const anchors = [];
  for (const re of ANCHORS) for (const m of text.matchAll(re)) anchors.push({ at: m.index, end: m.index + m[0].length, upTo: /exceed|maximum/i.test(m[0]) });
  if (!anchors.length) return null;
  let best = null;
  for (const m of text.matchAll(MONEY)) {
    const value = parseMoney(m[1]);
    if (!(value >= 1000 && value <= 20000000)) continue;
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    if (NOT_PRINCIPAL.test(before)) continue;
    const near = anchors.filter(a => a.end <= m.index && m.index - a.end <= 450).sort((a, b) => b.end - a.end);
    if (!near.length) continue;
    const whole = Math.floor(value);
    const agrees = w => !!w && (w.total === whole ||
      (w.thousands != null && w.thousands > 0 && w.thousands === Math.floor(whole / 1000) % 1000 &&
        (whole < 1000000 || w.millions === Math.floor(whole / 1000000))));
    // The nearest anchor ("Dollars (U.S.") can sit between the written-out amount and
    // the digits: check the words after each nearby anchor, nearest first.
    let anchor = near[0], words = wordsValue(text.slice(anchor.end, m.index));
    for (const a of near) {
      const w = wordsValue(text.slice(a.end, m.index));
      if (agrees(w)) { anchor = a; words = w; break; }
      if (w && (!words || w.seen > words.seen)) { anchor = a; words = w; }
    }
    const agree = agrees(words);
    const score = (agree ? 1000 : 0) - (m.index - anchor.end);
    if (!best || score > best.score) {
      // Credit lines: "the amount of principal that may be secured ... at any one time".
      const around = text.slice(Math.max(0, anchor.at - 120), Math.min(text.length, m.index + m[0].length + 160));
      const upTo = anchor.upTo || CREDIT_LINE.test(around);
      // The written-out amount says something else (a digit misread, or a stray one
      // glued on): keep the digits but show what the words say too.
      const alt = !agree && words && words.clean && words.total >= 1000 && words.total !== whole ? words.total + (value - whole) : null;
      best = { score, amount: value, kind: upTo ? 'up to' : 'principal', confidence: agree ? 'confirmed' : 'read', alt, text: text.slice(anchor.at, m.index + m[0].length + 12).trim().slice(0, 300) };
    }
  }
  if (!best) return null;
  delete best.score;
  return best;
}

// A BRT/OPA number printed on the page that isn't this property's.
function brtMismatch(rawText, parcel) {
  const text = String(rawText || '');
  const found = [];
  for (const m of text.matchAll(/BRT\s*(?:#|No\.?|Number)?\s*:?\s*(\d[\d\- ]{7,12}\d)/gi)) found.push(m[1].replace(/\D/g, ''));
  for (const m of text.matchAll(/PARCEL\s*(?:#|No\.?|Number)?\s*:?\s*(\d{2}-\d-\d{4}-\d{2})/gi)) found.push(m[1].replace(/\D/g, ''));
  const nine = found.filter(f => f.length === 9);
  if (!nine.length || !parcel) return null;
  return nine.includes(String(parcel)) ? null : nine[0];
}

// OCR workers use tesseract's fast English model: about 1.4x quicker than the default
// with the same amounts on test scans. It is kept in its own folder ('fast') so the
// default model already downloaded there is not picked up instead.
// Up to two workers read scans side by side when the server has the CPUs for it.
const OCR_LANG_PATH = 'https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/main';
const OCR_WORKERS = Math.max(1, Math.min(2, require('os').cpus().length || 1));
let ocrPool = [];        // [{ promise, busy }]
let ocrWaiters = [];     // resolvers waiting for a free worker
function makeWorker(cacheDir) {
  const { createWorker } = require('tesseract.js');
  const dir = path.join(cacheDir, 'fast');
  return fs.mkdir(dir, { recursive: true })
    .then(() => createWorker('eng', 1, { cachePath: dir, langPath: OCR_LANG_PATH, gzip: false }));
}
// Hands out a free worker (starting one if the pool is not full), or waits for one.
function takeWorker(cacheDir) {
  const free = ocrPool.find(w => !w.busy);
  if (free) { free.busy = true; return Promise.resolve(free); }
  if (ocrPool.length < OCR_WORKERS) {
    const slot = { promise: makeWorker(cacheDir), busy: true };
    slot.promise.catch(() => { ocrPool = ocrPool.filter(w => w !== slot); });
    ocrPool.push(slot);
    return Promise.resolve(slot);
  }
  return new Promise(resolve => ocrWaiters.push(resolve)).then(() => takeWorker(cacheDir));
}
function giveWorker(slot) {
  slot.busy = false;
  const next = ocrWaiters.shift();
  if (next) next();
}
async function endOcr() {
  const idle = ocrPool.filter(w => !w.busy);
  ocrPool = ocrPool.filter(w => w.busy);
  for (const w of idle) { try { await (await w.promise).terminate(); } catch (e) {} }
}

// Reads the amount from a mortgage PDF, a page at a time (up to three) until one has it.
// Recorded copies often start with a cover sheet, putting the amount on page 3; no copy
// read so far had it on page 4, so that page is no longer tried.
const OCR_PAGES = 3;
async function readMortgagePdf(pdf, parcel, cacheDir) {
  const slot = await takeWorker(cacheDir);
  try { return await readWith(await slot.promise, pdf, parcel); }
  finally { giveWorker(slot); }
}
async function readWith(worker, pdf, parcel) {
  let last = { why: '' }, mismatch = null, seen = '';
  for (let i = 0; i < OCR_PAGES; i++) {
    const { image, pageCount, why } = await pageImage(pdf, i);
    if (!image) { last.why = why || last.why; if (i >= pageCount - 1) break; continue; }
    const { data } = await worker.recognize(image);
    seen += (seen ? '\n--- page ' + (i + 1) + ' ---\n' : '') + String(data.text || '').slice(0, 3000);
    mismatch = mismatch || brtMismatch(data.text, parcel);
    // The amount sentence can run from the bottom of page 1 onto page 2: try the page
    // alone, then the pages read so far together.
    const found = findAmount(data.text) || (i > 0 ? findAmount(seen.slice(seen.lastIndexOf('\n--- page ' + i + ' ---\n') >= 0 ? seen.lastIndexOf('\n--- page ' + i + ' ---\n') : 0)) : null);
    if (found) return Object.assign(found, { page: i + 1, brtMismatch: mismatch });
    last.why = 'no amount found on the first pages';
    if (i >= pageCount - 1) break;
  }
  return { amount: null, why: last.why, brtMismatch: mismatch, seen };
}

// The free unofficial copy. The site makes it when the document's viewer is first
// opened, so an empty answer is retried once after opening the viewer.
async function freeCopy(fetcher, id) {
  const url = `/web/document/servepdf/DEGRADED-DOCC${id}.1.pdf/${id}.pdf?index=1`;
  let pdf = await fetcher.getBinary(url);
  if (pdf.slice(0, 5).toString() !== '%PDF-') {
    await fetcher.getText(`/web/document-image-pdfjs/DOCC${id}/${id}.pdf?allowDownload=true&index=1`);
    pdf = await fetcher.getBinary(url);
  }
  if (pdf.slice(0, 5).toString() !== '%PDF-') throw new Error('Records site did not send the document copy');
  return pdf;
}

// ---------------------------------------------------------------- city recordings

const surname = n => String(n || '').trim().split(/[\s,]+/)[0].toUpperCase();
const nameList = s => String(s || '').split(';').map(x => x.trim()).filter(Boolean);

// The deed that brought the house to its current family: the last one whose
// grantees share no surname with its grantors.
function ownerDeed(rows) {
  const deeds = rows.filter(r => DEED_TYPES.includes(r.document_type));
  for (let i = deeds.length - 1; i >= 0; i--) {
    const from = new Set(nameList(deeds[i].grantors).map(surname));
    if (!nameList(deeds[i].grantees).map(surname).some(s => from.has(s))) return deeds[i];
  }
  return null;
}

async function recordingsFor(parcels) {
  const byParcel = {};
  for (let i = 0; i < parcels.length; i += 80) {
    const chunk = parcels.slice(i, i + 80);
    const types = DEED_TYPES.concat(['MORTGAGE', 'ASSIGNMENT OF MORTGAGE']).map(sqlQuote).join(',');
    const rows = await carto(`SELECT opa_account_num, document_id, document_type, recording_date, grantors, grantees FROM rtt_summary WHERE opa_account_num IN (${chunk.map(sqlQuote).join(',')}) AND document_type IN (${types}) ORDER BY recording_date, document_id`);
    for (const r of rows) (byParcel[r.opa_account_num] = byParcel[r.opa_account_num] || []).push(r);
  }
  return byParcel;
}

// ---------------------------------------------------------------- store + run

function emptyStore() { return { updatedAt: null, parcels: {}, docs: {} }; }
async function readStore(file) {
  try { return Object.assign(emptyStore(), JSON.parse(await fs.readFile(file, 'utf8'))); } catch (e) { return emptyStore(); }
}
async function writeStore(file, store) {
  store.updatedAt = new Date().toISOString();
  const tmp = file + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(store));
  await fs.rename(tmp, file);
}

const state = { running: false, stopRequested: false, progress: null, file: null, store: null };
let writeChain = Promise.resolve();
function exclusive(fn) { const r = writeChain.then(fn, fn); writeChain = r.catch(() => {}); return r; }
async function storeFor(file) {
  if (state.store && state.file === file) return state.store;
  state.store = await readStore(file); state.file = file;
  return state.store;
}

const days = iso => (iso ? (Date.now() - Date.parse(iso)) / 86400000 : Infinity);
const PAID = /SATISF|RELEASE/i;

// Lists the current owner's mortgages for the given properties ([{ parcel }]) from
// the city's recordings. Payoffs and amounts come later from the Records site.
async function runCity(file, properties, { limit = Infinity, force = false } = {}) {
  if (state.running) return null;
  state.running = true; state.stopRequested = false;
  const store = await storeFor(file);
  const p = state.progress = newProgress('city');
  let sinceSave = 0;
  const save = async (now) => { if (now || ++sinceSave >= 10) { sinceSave = 0; await exclusive(() => writeStore(file, store)); } };
  try {
    const wanted = [...new Set(properties.map(x => String(x.parcel)).filter(x => /^\d{9}$/.test(x)))];
    // (Houses read before assignments were kept are read again once.)
    const due = wanted.filter(pn => force || !store.parcels[pn] || !store.parcels[pn].assignees || days(store.parcels[pn].checkedAt) > PARCEL_REFRESH_DAYS).slice(0, limit);
    // City recordings for every property that is due (one query per 80 houses).
    const recs = due.length ? await recordingsFor(due) : {};
    for (const pn of due) {
      const rows = recs[pn] || [];
      const deed = ownerDeed(rows);
      const since = deed ? isoDay(deed.recording_date) : '';
      const mortgages = rows.filter(r => r.document_type === 'MORTGAGE' && (!since || isoDay(r.recording_date) >= since));
      store.parcels[pn] = {
        checkedAt: new Date().toISOString(),
        ownerSince: since || null,
        deedDoc: deed ? String(deed.document_id) : null,
        deedFound: !!deed,
        mortgageDocs: mortgages.map(r => String(r.document_id)),
        // Who the owner's mortgages were assigned to, from the city data (no captcha).
        assignees: rows.filter(r => r.document_type === 'ASSIGNMENT OF MORTGAGE' && (!since || isoDay(r.recording_date) >= since))
          .map(r => ({ date: isoDay(r.recording_date), to: nameList(r.grantees) }))
      };
      for (const r of mortgages) {
        const id = String(r.document_id);
        store.docs[id] = Object.assign(store.docs[id] || {}, { date: isoDay(r.recording_date), borrowers: nameList(r.grantors), lender: nameList(r.grantees) });
      }
    }
    await save(true);
    p.properties = due.length;
    p.propertiesDone = due.length;
  } finally {
    await exclusive(() => writeStore(file, store)).catch(() => {});
    p.finishedAt = new Date().toISOString(); p.current = '';
    state.running = false;
  }
  return p;
}

function newProgress(step) {
  return { step, startedAt: new Date().toISOString(), finishedAt: null, properties: 0, propertiesDone: 0, mortgagesChecked: 0, documentsRead: 0, amountsFound: 0, errors: 0, current: '', lastError: '', waitingForVerification: false };
}
// Mortgages that still need the Records site: never checked, open and due for a
// payoff re-check, or open without an amount yet (up to 3 tries).
function recordsDue(d) {
  return !d.relatedAt || (d.status !== 'paid' && days(d.relatedAt) > RELATED_REFRESH_DAYS) || (d.status === 'open' && !d.ocrAt && (d.attempts || 0) < 3);
}
function pendingCount(store, parcels) {
  let n = 0;
  for (const pn of parcels) for (const id of ((store.parcels[pn] || {}).mortgageDocs || [])) if (store.docs[id] && recordsDue(store.docs[id])) n++;
  return n;
}

// ---- Records site work, done by the Philadelphia Records Lookup script in a
// person's own browser (scrapers/philly-records-tampermonkey.user.js). The script
// asks for the queue, fetches each mortgage's Related Documents and free copy on
// the Records site, and hands them here.

const needsRelated = d => !d.relatedAt || (d.status !== 'paid' && days(d.relatedAt) > RELATED_REFRESH_DAYS);
const needsCopy = d => d.status === 'open' && !d.ocrAt && (d.attempts || 0) < 3;

// The next mortgages to look up, in the order of the given properties.
async function queue(file, properties, limit = 50) {
  const store = await storeFor(file);
  const items = [];
  let remaining = 0;
  for (const pn of [...new Set(properties.map(x => String(x.parcel)))]) {
    for (const id of ((store.parcels[pn] || {}).mortgageDocs || [])) {
      const d = store.docs[id];
      if (!d || !recordsDue(d) || reading.has(id)) continue;
      remaining++;
      if (items.length < limit) items.push({ doc: id, parcel: pn, needRelated: needsRelated(d), needCopy: !needsRelated(d) && needsCopy(d) });
    }
  }
  return { items, remaining };
}

async function applyRelated(file, doc, html) {
  // A document with nothing related comes back as an empty page.
  if (String(html).trim() && !/Related Documents/i.test(String(html))) throw new Error('That is not a Related Documents page');
  return exclusive(async () => {
    const store = await storeFor(file);
    const d = store.docs[String(doc)];
    if (!d) throw new Error('Unknown mortgage document');
    d.related = parseRelated(html);
    d.relatedAt = new Date().toISOString();
    const payoff = d.related.find(r => PAID.test(r.type) && r.date >= d.date);
    d.status = payoff ? 'paid' : 'open';
    d.paidBy = payoff ? { doc: payoff.doc, date: payoff.date, type: payoff.type } : null;
    d.error = null;
    state.lastActivity = new Date().toISOString();
    await writeStore(file, store);
    return { status: d.status, needCopy: needsCopy(d) };
  });
}

// Reads the amount from a free copy (as many at once as there are OCR workers).
function applyCopy(file, doc, pdf) {
  return (async () => {
    if (!Buffer.isBuffer(pdf) || pdf.slice(0, 5).toString() !== '%PDF-') throw new Error('That is not a PDF');
    const store = await storeFor(file);
    const id = String(doc);
    const d = store.docs[id];
    if (!d) throw new Error('Unknown mortgage document');
    const parcel = Object.keys(store.parcels).find(pn => (store.parcels[pn].mortgageDocs || []).includes(id)) || '';
    let r;
    try { r = await readMortgagePdf(pdf, parcel, path.join(path.dirname(file), 'tesseract')); }
    finally { ocrIdleClose(); }
    return exclusive(async () => {
      d.attempts = (d.attempts || 0) + 1;
      d.ocrAt = new Date().toISOString();
      d.amount = r.amount;
      d.amountKind = r.kind || null;
      d.confidence = r.amount ? r.confidence : null;
      d.amountAlt = r.amount ? (r.alt || null) : null;
      d.amountText = r.text || '';
      d.ocrPage = r.page || null;
      d.brtMismatch = r.brtMismatch || null;
      d.ocrNote = r.amount ? '' : r.why;
      // What the scan read, kept when no amount was found, to see why.
      d.ocrSeen = r.amount ? undefined : (r.seen || '');
      d.error = null;
      state.lastActivity = d.ocrAt;
      await writeStore(file, store);
      return { amount: d.amount, kind: d.amountKind, confidence: d.confidence, note: d.ocrNote };
    });
  })();
}
// The tesseract workers stay loaded between documents and is let go after 5 idle minutes.
let ocrIdleTimer = null;
function ocrIdleClose() { clearTimeout(ocrIdleTimer); ocrIdleTimer = setTimeout(() => endOcr(), 5 * 60 * 1000); }

// The Records site had no copy of a document.
async function copyFailed(file, doc, error) {
  return exclusive(async () => {
    const store = await storeFor(file);
    const d = store.docs[String(doc)];
    if (!d) throw new Error('Unknown mortgage document');
    d.attempts = (d.attempts || 0) + 1;
    d.error = String(error || 'No copy on the Records site').slice(0, 200);
    await writeStore(file, store);
    return { attempts: d.attempts };
  });
}

// Copies waiting to be read in the background, so the script can go on to the next
// mortgage instead of waiting 30-60 s for each scan. Not handed out again meanwhile.
const reading = new Set();
function queueCopy(file, doc, pdf) {
  const id = String(doc);
  if (!Buffer.isBuffer(pdf) || pdf.slice(0, 5).toString() !== '%PDF-') throw new Error('That is not a PDF');
  if (reading.has(id)) return { queued: true, reading: reading.size };
  reading.add(id);
  applyCopy(file, id, pdf)
    .catch(e => copyFailed(file, id, 'Reading the copy failed: ' + e.message).catch(() => {}))
    .finally(() => reading.delete(id));
  return { queued: true, reading: reading.size };
}
function readingCount() { return reading.size; }

function stop() { if (state.running) state.stopRequested = true; return state.running; }
function status() { return { running: state.running, progress: state.progress, lastActivity: state.lastActivity || null }; }

async function setManualAmount(file, doc, amount) {
  return exclusive(async () => {
    const store = await storeFor(file);
    const d = store.docs[String(doc)];
    if (!d) throw new Error('Unknown mortgage document');
    d.manualAmount = amount == null || amount === '' ? null : Number(amount);
    await writeStore(file, store);
    return d;
  });
}
async function snapshot(file) { return state.store && state.file === file ? state.store : readStore(file); }

// ---------------------------------------------------------------- card summary

// namesMatch (shared with the address matching) comes from philly-pipeline.js.

// The mortgages part of a Philadelphia card. complaint = { plaintiffs: [], servicer, amount }.
function summarize(store, parcel, { marketValue = null, complaint = null } = {}) {
  const pr = store && store.parcels && store.parcels[String(parcel)];
  if (!pr) return null;
  const list = pr.mortgageDocs.map(id => {
    const d = store.docs[id] || {};
    const assignments = (d.related || []).filter(r => /ASSIGN/i.test(r.type)).sort((a, b) => a.date.localeCompare(b.date));
    const holder = assignments.length ? assignments[assignments.length - 1].to.join('; ') : (d.lender || []).join('; ');
    const amount = d.manualAmount != null ? d.manualAmount : d.amount;
    return {
      doc: id,
      date: d.date || '',
      lender: (d.lender || []).join('; '),
      holder,
      assigned: assignments.length > 0,
      modified: (d.related || []).some(r => /MISC|MODIF/i.test(r.type)),
      status: d.status || 'unknown',
      paidDate: d.paidBy ? d.paidBy.date : '',
      paidType: d.paidBy ? d.paidBy.type : '',
      amount: amount != null ? amount : null,
      amountKind: d.manualAmount != null ? 'entered' : (d.amountKind || null),
      confidence: d.manualAmount != null ? 'entered' : (d.confidence || null),
      amountText: d.amountText || '',
      amountAlt: d.manualAmount != null ? null : (d.amountAlt || null),
      ocrNote: d.ocrNote || '',
      brtMismatch: d.brtMismatch || null,
      error: d.error || null,
      pending: !d.relatedAt || (d.status === 'open' && !d.ocrAt),
      url: freeCopyUrl(id),
      pageUrl: documentUrl(id),
      foreclosing: false
    };
  }).sort((a, b) => b.date.localeCompare(a.date));
  const open = list.filter(m => m.status === 'open');
  // Which open mortgage the plaintiff is foreclosing: its lender or latest assignee matches the plaintiff/servicer.
  if (complaint) {
    const who = (complaint.plaintiffs || []).concat(complaint.servicer || []).filter(Boolean);
    const hits = open.filter(m => who.some(w => namesMatch(w, m.holder) || namesMatch(w, m.lender)));
    if (hits.length === 1) hits[0].foreclosing = true;
    else if (!hits.length && open.length === 1) open[0].foreclosing = true;
    else if (hits.length > 1) hits.sort((a, b) => (b.amount || 0) - (a.amount || 0))[0].foreclosing = true;
  }
  // Address check: a mortgage on this house since the owner bought it was made or
  // assigned to the plaintiff (or its servicer). Null without the complaint's names.
  let plaintiffRecorded = null;
  if (complaint) {
    const who = (complaint.plaintiffs || []).concat(complaint.servicer || []).filter(Boolean);
    if (who.length) plaintiffRecorded = list.some(m => who.some(w => namesMatch(w, m.lender) || namesMatch(w, m.holder)))
      || (pr.assignees || []).some(a => who.some(w => namesMatch(w, a.to.join('; '))));
    // A mortgage held through MERS can change hands with nothing recorded with the
    // city, so the plaintiff missing from the record proves nothing: unconfirmed.
    if (plaintiffRecorded === false && list.some(m => m.status !== 'paid' && /ELECTRONIC REGISTRATION/i.test(m.lender))) plaintiffRecorded = 'unconfirmed';
  }
  const others = open.filter(m => !m.foreclosing);
  const known = others.filter(m => m.amount != null);
  const otherOpenTotal = known.reduce((s, m) => s + m.amount, 0);
  const otherUnknown = others.length - known.length;
  const foreclosed = open.find(m => m.foreclosing);
  const firstDebt = complaint && complaint.amount ? complaint.amount : (foreclosed && foreclosed.amount) || 0;
  const equity = marketValue && (foreclosed || !complaint) ? Math.round(marketValue - firstDebt - otherOpenTotal) : null;
  return {
    checkedAt: pr.checkedAt,
    ownerSince: pr.ownerSince,
    olderMayBeMissing: !pr.deedFound || (pr.ownerSince && pr.ownerSince < '2000-06-01'),
    pending: list.some(m => m.pending),
    list,
    openCount: open.length,
    otherOpenCount: others.length,
    otherOpenTotal,
    otherOpenUnknown: otherUnknown,
    foreclosingFound: !!foreclosed,
    plaintiffRecorded,
    equity,
    equityPartial: otherUnknown > 0
  };
}

module.exports = {
  parseRelated, pageImage, findAmount, wordsValue, brtMismatch, readMortgagePdf, endOcr,
  ownerDeed, recordingsFor, readStore, runCity, queue, applyRelated, applyCopy, queueCopy, readingCount, copyFailed, pendingCount, stop, status, setManualAmount, snapshot, summarize, namesMatch,
  freeCopyUrl, documentUrl
};
