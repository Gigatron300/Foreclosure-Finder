// ==UserScript==
// @name         Philadelphia Docket Lookup
// @namespace    http://tampermonkey.net/
// @version      1.15
// @description  Looks up each case from a "Civil Court Listings Results" CSV on the Philadelphia civil docket site and exports address, debt and status as a CSV
// @match        https://fjdefile.phila.gov/efsfjd/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_xmlhttpRequest
// @connect      foreclosure-finder.onrender.com
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==

// Parsing helpers live in PhillyDocketCore so they can be tested in Node / a headless browser.
(function(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PhillyDocketCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  function parseCsv(text) {
    const rows = [];
    let row = [], field = '', quoted = false;
    const s = String(text || '').replace(/^﻿/, '');
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quoted) {
        if (ch === '"' && s[i + 1] === '"') { field += '"'; i++; }
        else if (ch === '"') quoted = false;
        else field += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && s[i + 1] === '\n') i++;
        row.push(field); field = '';
        if (row.some(v => v !== '')) rows.push(row);
        row = [];
      } else field += ch;
    }
    row.push(field);
    if (row.some(v => v !== '')) rows.push(row);
    return rows;
  }

  // Rows of the court's "Civil Court Listings Results" CSV, keyed by its header names.
  function listingsFromCsv(text) {
    const rows = parseCsv(text);
    if (!rows.length) return [];
    const head = rows[0].map(h => h.trim().toLowerCase());
    const col = (name) => head.findIndex(h => h.includes(name));
    const iCase = col('case id'), iWhen = col('hearing'), iCaption = col('caption'),
      iEvent = col('event type'), iCourt = col('court type'), iType = col('case type'), iAtty = col('attorney'),
      iStage = head.indexOf('stage'); // only in this script's own Export CSV
    if (iCase < 0) throw new Error('No "Case ID" column in this CSV');
    const seen = new Set();
    const out = [];
    rows.slice(1).forEach(r => {
      const caseId = (r[iCase] || '').trim();
      if (!/^\d{9}$/.test(caseId) || seen.has(caseId)) return;
      seen.add(caseId);
      out.push({
        caseId,
        hearing: iWhen >= 0 ? (r[iWhen] || '').trim() : '',
        caption: iCaption >= 0 ? (r[iCaption] || '').trim() : '',
        event: iEvent >= 0 ? (r[iEvent] || '').trim() : '',
        court: iCourt >= 0 ? (r[iCourt] || '').trim() : '',
        caseType: iType >= 0 ? (r[iType] || '').trim() : '',
        attorneys: iAtty >= 0 ? (r[iAtty] || '').replace(/\s+/g, ' ').trim() : '',
        stage: iStage >= 0 ? (r[iStage] || '').trim() : ''
      });
    });
    return out;
  }

  // Philadelphia case IDs start with the year and month filed: 260301234 = March 2026.
  function filedYearFromCaseId(caseId) {
    const m = String(caseId || '').match(/^(\d{2})(\d{2})/);
    return m ? 2000 + +m[1] : null;
  }

  const clean = (t) => String(t || '').replace(/ /g, ' ').replace(/[ \t]+/g, ' ').trim();
  const lines = (t) => String(t || '').replace(/ /g, ' ').split(/\n+/).map(clean).filter(Boolean);
  const DATE_RE = /^\d{2}-[A-Z]{3}-\d{4}/;
  const PARTY_TYPE_RE = /^(PLAINTIFF|DEFENDANT|ATTORNEY FOR (PLAINTIFF|DEFENDANT)|GARNISHEE|INTERVENOR|ADDITIONAL DEFENDANT|TERRE TENANT|.*\bDEFENDANT\b.*|.*\bPLAINTIFF\b.*)$/;

  function cellsOf(tr) {
    return Array.from(tr.children).filter(el => /^(TD|TH)$/.test(el.tagName));
  }

  // Reads a Civil Docket Report page (the result of "Display Civil Docket Report").
  function parseDocketPage(doc) {
    const body = doc.body ? (doc.body.innerText || doc.body.textContent || '') : '';
    const out = { found: false, parties: [], entries: [], events: [] };

    const trs = Array.from(doc.querySelectorAll('tr'));
    const label = {};
    trs.forEach(tr => {
      const c = cellsOf(tr);
      if (c.length >= 2) {
        const k = clean(c[0].textContent);
        if (/^(Case ID|Case Caption|Filing Date|Court|Location|Jury|Case Type|Status):$/.test(k) && !(k in label)) {
          label[k] = clean(c[1].textContent);
        }
      }
    });
    const pick = (k) => {
      if (label[k + ':']) return label[k + ':'];
      const m = body.match(new RegExp(k + ':[ \\t]*([^\\n\\r]+)'));
      return m ? clean(m[1]) : '';
    };
    out.caseId = pick('Case ID');
    if (!/^\d{9}$/.test(out.caseId)) {
      // "Report Cancelled. The case does not exist or is unavailable." (sealed,
      // impounded or a bad number): a normal answer, not the site refusing searches.
      if (/report cancell?ed|does not exist or is unavailable/i.test(body)) {
        out.unavailable = true;
        out.message = 'The case does not exist or is unavailable';
        return out;
      }
      out.message = clean(body).slice(0, 300);
      return out;
    }
    out.found = true;
    out.caption = pick('Case Caption');
    out.filingDate = pick('Filing Date').replace(/^[A-Za-z]+\s*,\s*/, '');
    out.court = pick('Court');
    out.caseType = pick('Case Type');
    out.status = pick('Status');

    // Case Parties: a row with the party type and name, then an "Address:" row.
    let lastParty = null;
    // Docket Entries: a row starting with DD-MON-YYYY, then "Documents:" / "Docket Entry:" rows.
    let lastEntry = null;
    trs.forEach(tr => {
      const c = cellsOf(tr);
      if (!c.length) return;
      const texts = c.map(td => clean(String(td.innerText || td.textContent || "").replace(/\s+/g, " ")));
      const first = texts[0];

      if (first === 'Address:' && lastParty && c[1]) {
        const addr = lines(c[1].innerText || c[1].textContent);
        lastParty.address = addr;
        lastParty = null;
        return;
      }
      const typeIdx = texts.findIndex(t => PARTY_TYPE_RE.test(t) && t.length < 40);
      if (typeIdx >= 0 && texts[typeIdx + 1] && /^\d+$/.test(texts[0] || '')) {
        lastParty = { type: texts[typeIdx], name: texts[typeIdx + 1], address: [] };
        out.parties.push(lastParty);
        return;
      }

      if (DATE_RE.test(first) && c.length >= 2 && !DATE_RE.test(texts[1] || '')) {
        lastEntry = {
          date: first.replace(/\s+/g, ' '),
          type: texts[1] || '',
          party: texts[2] || '',
          amount: texts[3] || '',
          text: ''
        };
        out.entries.push(lastEntry);
        return;
      }
      if (first === 'Docket Entry:' && lastEntry) {
        const t = texts[1] || '';
        lastEntry.text = /^none\.?$/i.test(t) ? '' : t;
        return;
      }
      // Case Event Schedule: event name, then a DD-MON-YYYY date.
      if (c.length >= 3 && !DATE_RE.test(first) && DATE_RE.test(texts[1] || '') && first !== 'Docket Entry:') {
        out.events.push({ event: first, when: texts[1], room: texts[2] || '', location: texts[3] || '' });
      }
    });
    return out;
  }

  // The first address line that is a name (a company), not a street or PO box.
  function nameLine(address) {
    const first = (address || [])[0] || '';
    if (/^(\d|P\.?\s?O\.?\s+BOX)/i.test(first)) return '';
    if (/\b(SQUARE|STREET|ST|ROAD|RD|AVENUE|AVE|BLVD|BOULEVARD|DRIVE|DR|PLACE|PL|LANE|LN|PIKE|PARKWAY|PKWY|WAY|SUITE|STE|FLOOR|FL|PLAZA|CENTER)\.?$/i.test(first)) return '';
    return first;
  }

  function money(s) {
    const m = String(s || '').match(/\$?\s*([\d,]+\.\d{2})/);
    return m ? +m[1].replace(/,/g, '') : null;
  }

  function entryTime(e) {
    const m = String(e && e.date || '').match(/^(\d{2})-([A-Z]{3})-(\d{4})/);
    return m ? Date.parse(m[2] + ' ' + m[1] + ', ' + m[3]) : NaN;
  }

  // How far a Philadelphia mortgage foreclosure has gone, read from its docket entries.
  // Steps: 1 filed/serving -> 2 conciliation (diversion program; default judgment is
  // stayed) -> 3 released to proceed -> 4 judgment requested -> 5 judgment ->
  // 6 writ of execution -> 7 sheriff sale listed. Closed and bankruptcy pauses override.
  const STAGES = {
    1: 'Filed / serving owner',
    2: 'In conciliation',
    3: 'Released to proceed',
    4: 'Judgment requested',
    5: 'Judgment entered',
    6: 'Writ of execution',
    7: 'Sheriff sale listed'
  };

  function classifyCase(docket) {
    const entries = docket.entries || [];
    const status = String(docket.status || '').toUpperCase();
    const line = (e) => (e.type + ' ' + (e.text || '')).toUpperCase();
    const typeHas = (re) => entries.some(e => re.test(String(e.type).toUpperCase()));
    const lineHas = (re) => entries.some(e => re.test(line(e)));
    const lastIndex = (re, onType) => {
      for (let i = entries.length - 1; i >= 0; i--) {
        if (re.test(onType ? String(entries[i].type).toUpperCase() : line(entries[i]))) return i;
      }
      return -1;
    };
    const signals = [];

    let stage = 1;
    if (typeHas(/CONCILIATION/)) stage = 2;
    if (lineHas(/MAY PROCEED|PERMITTED TO PROCEED|REMOVED FROM (THE )?(RESIDENTIAL MORTGAGE FORECLOSURE )?(DIVERSION )?PROGRAM|DIVERSION PROGRAM (IS )?(COMPLETED|CONCLUDED|TERMINATED)|FAILED TO APPEAR|DID NOT APPEAR|NO FURTHER CONCILIATION/)) stage = 3;
    if (typeHas(/MOTION FOR SUMMARY JUDGMENT|PRAECIPE.*JUDGMENT|NOTICE.*(237|DEFAULT)|10.DAY NOTICE/)) stage = Math.max(stage, 4);
    const judgmentAt = lastIndex(/(^|[^A-Z])(JUDGMENT|ASSESSMENT OF DAMAGES)/, true);
    const judgmentEntry = judgmentAt >= 0 ? String(entries[judgmentAt].type).toUpperCase() : '';
    if (judgmentAt >= 0 && !/MOTION|PETITION|ANSWER|RESPONSE|BRIEF|PRAECIPE|NOTICE|VACATE|OPEN|STRIKE/.test(judgmentEntry)) {
      const vacatedAfter = entries.slice(judgmentAt + 1).some(e => /VACATED|OPENED|STRICKEN|STRUCK/.test(line(e)) && /JUDGMENT/.test(line(e)));
      if (!vacatedAfter) stage = Math.max(stage, 5);
      else signals.push('Judgment vacated');
    }
    if (typeHas(/WRIT OF EXECUTION/)) stage = Math.max(stage, 6);
    if (typeHas(/SHERIFF|3129/) || lineHas(/RULE 3129|SHERIFF.?S SALE (IS |WAS )?(SCHEDULED|LISTED|POSTPONED|STAYED)/)) stage = Math.max(stage, 7);

    const closed = /CLOSED|DISCONTINU|SETTLED|DISMISS|TERMINAT|NON PROS|SATISFIED|ENDED/.test(status) ||
      typeHas(/DISCONTINU|SETTLED|DISMISS|NON PROS|SATISFACTION|ENDED/);
    const pausedBankruptcy = /DEFERRED/.test(status) && lineHas(/BANKRUPTCY/);

    // Conference history and how engaged the owner is.
    const conferences = entries.filter(e => /CONCILIATION CONF (SCHEDULED|RESCHEDULED)/.test(String(e.type).toUpperCase())).length;
    const reschedules = entries.filter(e => /CONCILIATION CONF RESCHEDULED/.test(String(e.type).toUpperCase())).length;
    if (reschedules) signals.push(reschedules + ' conference reschedule' + (reschedules > 1 ? 's' : ''));
    const lastResched = lastIndex(/CONCILIATION CONF RESCHEDULED/, true);
    if (lastResched >= 0 && /ATTEMPTING TO REACH AN AGREEMENT|LOAN MODIFICATION|TRIAL (PAYMENT|PERIOD|MODIFICATION)|FINANCIAL PACKAGE/.test(line(entries[lastResched]))) {
      signals.push(/ATTEMPTING TO REACH AN AGREEMENT/.test(line(entries[lastResched])) ? 'Owner negotiating with lender' : 'Loss-mitigation review');
    }
    const notFound = entries.filter(e => /NOT FOUND/.test(line(e))).length;
    if (notFound) signals.push('Owner not found at service x' + notFound + ' (possible vacancy)');
    const defenseAttorney = (docket.parties || []).some(p => /ATTORNEY FOR DEFENDANT/.test(p.type));
    const answered = typeHas(/^ANSWER|PRELIMINARY OBJECTION|NEW MATTER|COUNTERCLAIM/);
    if (defenseAttorney) signals.push('Owner has a lawyer');
    if (answered) signals.push('Owner answered / contested');
    if (lineHas(/BANKRUPTCY/)) signals.push(pausedBankruptcy ? 'Paused: bankruptcy' : 'Past bankruptcy');
    if (typeHas(/INACTIVITY|230\.2/)) signals.push('Went inactive once');

    // Urgency mirrors the NJ ladder: writ / sale = HIGH, judgment or released = MEDIUM.
    let urgency = 'NONE';
    if (closed) urgency = 'NONE';
    else if (stage >= 6) urgency = 'HIGH';
    else if (stage >= 3) urgency = 'MEDIUM';
    if (pausedBankruptcy && urgency !== 'NONE') urgency = 'MEDIUM';

    const filedAt = entries.length ? entryTime(entries[0]) : NaN;
    const ageMonths = isNaN(filedAt) ? '' : Math.max(0, Math.round((Date.now() - filedAt) / (30.44 * 86400000)));
    const lastAt = entries.length ? entryTime(entries[entries.length - 1]) : NaN;
    const quietDays = isNaN(lastAt) ? '' : Math.max(0, Math.round((Date.now() - lastAt) / 86400000));

    return {
      stageNumber: closed ? 0 : stage,
      stage: closed ? 'Closed' : (pausedBankruptcy ? STAGES[stage] + ' (paused: bankruptcy)' : STAGES[stage]),
      urgency,
      signals: signals.join('; '),
      conferences,
      ageMonths,
      quietDays
    };
  }

  // One summary line per case, for the export.
  function summarize(listing, docket) {
    const parties = docket.parties || [];
    const entries = docket.entries || [];
    const plaintiffs = parties.filter(p => p.type === 'PLAINTIFF');
    const defendants = parties.filter(p => /DEFENDANT/.test(p.type) && !/^ATTORNEY/.test(p.type));
    // The property is usually the defendants' Philadelphia address; take the most common one.
    const addrCount = {};
    defendants.forEach(d => {
      const a = d.address || [];
      if (!a.length) return;
      const key = a.join(' | ');
      addrCount[key] = (addrCount[key] || 0) + (/PHILADELPHIA/i.test(key) ? 2 : 1);
    });
    const bestAddr = Object.keys(addrCount).sort((a, b) => addrCount[b] - addrCount[a])[0] || '';
    const addrLines = bestAddr ? bestAddr.split(' | ') : [];
    const complaint = entries.find(e => /COMPLAINT FILED/.test(e.type) && money(e.amount) != null);
    const judgment = entries.filter(e => /JUDGMENT|ASSESSMENT OF DAMAGES/.test(e.type) && money(e.amount) != null).pop();
    const latest = entries[entries.length - 1] || null;
    const allText = entries.map(e => e.type + ' ' + e.text).join(' ');
    const now = Date.now();
    const upcoming = (docket.events || []).find(e => {
      const d = Date.parse(e.when.replace(/^(\d{2})-([A-Z]{3})-(\d{4})/, '$2 $1 $3'));
      return !isNaN(d) && d >= now - 86400000;
    }) || (docket.events || [])[0] || null;
    const firstAttorney = parties.find(p => p.type === 'ATTORNEY FOR PLAINTIFF' && nameLine(p.address));
    const heirs = defendants.some(d => /DECEASED|HEIRS|ESTATE OF|ADMINISTRAT|EXECUT/.test(d.name));
    const stage = classifyCase(docket);
    return {
      stage: stage.stage,
      stageNumber: stage.stageNumber,
      urgency: stage.urgency,
      signals: stage.signals,
      conferences: stage.conferences,
      ageMonths: stage.ageMonths,
      quietDays: stage.quietDays,
      // Compact docket history, kept so the site can re-read the stage later.
      history: entries.map(e => ({ d: e.date.slice(0, 11), t: e.type, x: (e.text || '').slice(0, 160), a: e.amount || '' })),
      caseId: listing.caseId,
      filed: docket.filingDate || '',
      hearing: listing.hearing || '',
      caseType: docket.caseType || listing.caseType || '',
      status: docket.status || '',
      plaintiff: plaintiffs.map(p => p.name).join('; ') || listing.caption,
      plaintiffServicer: plaintiffs.map(p => nameLine(p.address)).filter(Boolean).join('; '),
      defendants: defendants.map(d => d.name).join('; '),
      street: addrLines[0] || '',
      cityStateZip: addrLines.slice(1).join(', '),
      complaintAmount: complaint ? money(complaint.amount) : '',
      judgmentAmount: judgment ? money(judgment.amount) : '',
      bankruptcy: /BANKRUPTCY/.test(allText) ? (/DEFERRED/.test(docket.status || '') ? 'YES (deferred now)' : 'YES (past)') : '',
      sheriffSale: entries.some(e => /WRIT OF EXECUTION|SHERIFF/.test(e.type)) ? 'YES' : '',
      nextEvent: upcoming ? upcoming.event : '',
      nextEventDate: upcoming ? upcoming.when : '',
      latestEntryDate: latest ? latest.date : '',
      latestEntry: latest ? (latest.type + (latest.text ? ': ' + latest.text : '')).slice(0, 400) : '',
      plaintiffFirm: firstAttorney ? nameLine(firstAttorney.address) : '',
      deceasedOwner: heirs ? 'YES' : '',
      defenseAttorney: parties.some(p => /ATTORNEY FOR DEFENDANT/.test(p.type)),
      entryCount: entries.length
    };
  }

  const EXPORT_COLUMNS = [
    ['caseId', 'Case ID'], ['stage', 'Stage'], ['urgency', 'Urgency'], ['signals', 'Signals'],
    ['ageMonths', 'Months Since Filing'], ['conferences', 'Conferences'], ['quietDays', 'Days Since Last Entry'],
    ['filed', 'Filed'], ['hearing', 'Hearing'], ['caseType', 'Case Type'],
    ['status', 'Status'], ['plaintiff', 'Plaintiff'], ['plaintiffServicer', 'Plaintiff c/o'],
    ['defendants', 'Defendants'], ['street', 'Property Street'], ['cityStateZip', 'City State Zip'],
    ['complaintAmount', 'Complaint Amount'], ['judgmentAmount', 'Judgment Amount'],
    ['bankruptcy', 'Bankruptcy'], ['deceasedOwner', 'Deceased Owner / Heirs'], ['sheriffSale', 'Sheriff Sale Mentioned'],
    ['nextEvent', 'Next Event'], ['nextEventDate', 'Next Event Date'],
    ['latestEntryDate', 'Latest Entry Date'], ['latestEntry', 'Latest Entry'],
    ['plaintiffFirm', 'Plaintiff Law Firm'], ['entryCount', 'Docket Entries'], ['error', 'Lookup Error']
  ];

  function toCsv(rows) {
    const esc = (v) => {
      const s = v == null ? '' : String(v);
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    return [EXPORT_COLUMNS.map(c => c[1]).join(',')]
      .concat(rows.map(r => EXPORT_COLUMNS.map(c => esc(r[c[0]])).join(',')))
      .join('\r\n');
  }

  return { parseCsv, listingsFromCsv, filedYearFromCaseId, parseDocketPage, classifyCase, summarize, toCsv, money };
});

(async function() {
  'use strict';
  if (typeof GM_getValue === 'undefined' || typeof document === 'undefined') return;
  const Core = globalThis.PhillyDocketCore;

  const KEY = 'pdl_state_v1';
  const RESULTS_KEY = 'pdl_results_v1';
  const MAX_FAILS_IN_A_ROW = 2;
  const MAX_TRIES_PER_CASE = 2;

  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  // The default pace went 6-12 s (v1.6) -> 2-4 s (v1.7) -> 0.5-1.5 s (v1.9, like the NJ script);
  // move saved old defaults along.
  { const mn = GM_getValue('pdl_min', null), mx = GM_getValue('pdl_max', null);
    if ((mn === 6 && mx === 12) || (mn === 2 && mx === 4)) { GM_setValue('pdl_min', 0.5); GM_setValue('pdl_max', 1.5); } }
  const rand = (a, b) => Math.floor(a + Math.random() * (b - a + 1));
  const load = (k, d) => { try { const v = GM_getValue(k, null); return v ? JSON.parse(v) : d; } catch { return d; } };
  const save = (k, v) => GM_setValue(k, JSON.stringify(v));
  const getState = () => load(KEY, null);
  const setState = (s) => save(KEY, s);
  const getResults = () => load(RESULTS_KEY, {});
  const setResults = (r) => save(RESULTS_KEY, r);

  // Results go to the Philadelphia pipeline on the site as they are found.
  const serverUrl = () => String(GM_getValue('pdl_server', 'https://foreclosure-finder.onrender.com')).replace(/\/+$/, '');
  const siteToken = () => String(GM_getValue('pdl_token', 'website'));
  function postToSite(summaries) {
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url: serverUrl() + '/api/philadelphia/dockets?token=' + encodeURIComponent(siteToken()),
        headers: { 'Content-Type': 'application/json', 'X-Auth-Token': siteToken() },
        data: JSON.stringify({ cases: summaries }),
        timeout: 60000,
        onload: (r) => {
          let body = null;
          try { body = JSON.parse(r.responseText); } catch (e) {}
          resolve(r.status >= 200 && r.status < 300 ? { ok: true, body } : { ok: false, error: (body && body.error) || ('HTTP ' + r.status) });
        },
        onerror: () => resolve({ ok: false, error: 'Could not reach ' + serverUrl() }),
        ontimeout: () => resolve({ ok: false, error: 'The site did not answer in time' })
      });
    });
  }
  async function sendUnsent(all) {
    const results = getResults();
    const rows = Object.values(results).filter(r => !r.error && (all || !r.sentAt));
    if (!rows.length) return { ok: true, sent: 0 };
    let sent = 0, lastError = '';
    for (let i = 0; i < rows.length; i += 25) {
      const chunk = rows.slice(i, i + 25);
      const res = await postToSite(chunk.map(r => { const c = Object.assign({}, r); delete c.sentAt; delete c.sendError; return c; }));
      const now = Date.now();
      chunk.forEach(r => { if (res.ok) { results[r.caseId].sentAt = now; delete results[r.caseId].sendError; } else results[r.caseId].sendError = res.error; });
      if (res.ok) sent += chunk.length; else lastError = res.error;
    }
    setResults(results);
    return { ok: !lastError, sent, error: lastError };
  }

  const path = location.pathname;
  const page =
    /zp_dktrpt_setup_idx/.test(path) ? 'DOCKET_FORM' :
    /zp_dktrpt_search/.test(path) ? 'DOCKET_RESULT' :
    /zp_main_idx/.test(path) ? 'MENU' :
    /zp_disclaimer/.test(path) ? 'DISCLAIMER' : 'OTHER';

  if (page === 'DOCKET_FORM') GM_setValue('pdl_form_url', location.href);

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function panel() {
    let el = document.getElementById('pdl-panel');
    if (!el) {
      el = document.createElement('div');
      el.id = 'pdl-panel';
      el.style.cssText = 'position:fixed;top:10px;right:10px;width:360px;z-index:99999;background:#0f172a;color:#e2e8f0;border-radius:12px;padding:14px;font:13px system-ui,sans-serif;box-shadow:0 8px 32px rgba(0,0,0,.6);border:1px solid #334155;';
      document.body.appendChild(el);
    }
    return el;
  }
  const btn = (id, label, bg) => `<button id="${id}" style="padding:7px 10px;margin:3px 4px 3px 0;border:none;border-radius:6px;cursor:pointer;background:${bg};color:#fff;font-weight:600">${label}</button>`;

  function retryCases(results) {
    return Object.values(results)
      .filter(r => r.error && !['Not found', 'Unavailable (sealed or not found)'].includes(r.error))
      .map(({ caseId, hearing, caseType, plaintiff }) => ({ caseId, hearing, caseType, caption: plaintiff }));
  }

  function recheckErrors() {
    const previous = getState();
    if (previous?.running) return;
    const queue = retryCases(getResults());
    if (!queue.length) return render('No saved lookup errors to re-check.');
    const paused = previous && previous.index < previous.queue.length;
    const suspended = paused ? (previous.retry ? previous.suspended : previous) : null;
    setState({ running: true, retry: true, runId: Date.now(), suspended, queue, index: 0,
      found: 0, missed: 0, errors: 0, fails: 0, ...readPace() });
    render('Re-checking ' + queue.length + ' saved lookup errors...');
    goToForm();
  }

  function render(msg, tone) {
    const st = getState();
    const results = getResults();
    const doneCount = Object.keys(results).length;
    const el = panel();
    const color = { error: '#f87171', ok: '#4ade80', warn: '#fbbf24' }[tone] || '#93c5fd';
    let body = `<div style="font-weight:700;color:#38bdf8;font-size:15px;margin-bottom:6px">Philadelphia Docket Lookup v1.15</div>`;
    if (st && st.running) {
      const pct = st.queue.length ? Math.round(st.index / st.queue.length * 100) : 0;
      const cur = st.queue[st.index];
      body += `<div style="height:6px;background:#1e293b;border-radius:3px;overflow:hidden;margin:6px 0"><div style="height:100%;width:${pct}%;background:#38bdf8"></div></div>
        <div>Case ${Math.min(st.index + 1, st.queue.length)} of ${st.queue.length}${cur ? ' · <b>' + esc(cur.caseId) + '</b>' : ''}</div>
        <div style="color:#94a3b8">Found ${st.found} · Not found ${st.missed} · Errors ${st.errors}</div>
        <div>Consecutive errors ${st.fails || 0}/${MAX_FAILS_IN_A_ROW} | Confirmed cleanups ${st.cleanups || 0}</div>
        ${btn('pdl-pause', 'Pause', '#b45309')}`;
    } else {
      const paused = st && st.queue && st.index < st.queue.length;
      const retryCount = retryCases(results).length;
      const unsent = Object.values(results).filter(r => !r.error && !r.sentAt).length;
      body += `<div style="color:#94a3b8;margin-bottom:6px">${doneCount} case(s) looked up so far${unsent ? ' · <span style="color:#fbbf24">' + unsent + ' not on the site yet</span>' : ''}.</div>
        <label style="display:block;margin:4px 0">Court Listings CSV <input id="pdl-file" type="file" accept=".csv" style="width:100%;margin-top:3px"></label>
        <label style="display:block;margin:4px 0"><input id="pdl-skip" type="checkbox" ${GM_getValue('pdl_skip', true) ? 'checked' : ''}> Skip cases looked up in the last 7 days</label>
        <label style="display:block;margin:4px 0"><input id="pdl-skip-closed" type="checkbox" ${GM_getValue('pdl_skip_closed', true) ? 'checked' : ''}> Skip closed cases</label>
        <label style="display:block;margin:4px 0">Seconds between cases <input id="pdl-min" type="number" step="0.5" min="0.5" value="${esc(GM_getValue('pdl_min', 0.5))}" style="width:45px;background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:4px;padding:2px 4px"> to <input id="pdl-max" type="number" step="0.5" min="0.5" value="${esc(GM_getValue('pdl_max', 1.5))}" style="width:45px;background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:4px;padding:2px 4px"></label>
        <div style="margin-top:6px">${btn('pdl-start', 'Start', '#2563eb')}${btn('pdl-test', 'Test (3)', '#475569')}${paused ? btn('pdl-resume', 'Resume (' + (st.queue.length - st.index) + ' left)', '#0f766e') : ''}</div>
        <div>${btn('pdl-retry', 'Re-check Errors (' + retryCount + ')', '#b45309')}</div>
        <div>${btn('pdl-send', 'Send to site', '#7c3aed')}${btn('pdl-export', 'Export CSV', '#16a34a')}${btn('pdl-clear', 'Clear results', '#7f1d1d')}</div>
        <details style="margin-top:6px;color:#94a3b8"><summary style="cursor:pointer">Site settings</summary>
          <label style="display:block;margin:4px 0">Site <input id="pdl-server" value="${esc(serverUrl())}" style="width:100%;background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:4px;padding:2px 4px"></label>
          <label style="display:block;margin:4px 0">Site password <input id="pdl-token" type="password" value="${esc(siteToken())}" style="width:100%;background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:4px;padding:2px 4px"></label>
          ${btn('pdl-save-site', 'Save', '#334155')}
        </details>`;
    }
    body += `<div id="pdl-msg" style="margin-top:8px;padding:7px;background:#1e293b;border-radius:6px;color:${color};min-height:18px">${esc(msg || '')}</div>`;
    el.innerHTML = body;

    const on = (id, fn) => { const b = document.getElementById(id); if (b) b.addEventListener('click', fn); };
    on('pdl-pause', () => { const s = getState(); if (s) { s.running = false; delete s.recoveryId; setState(s); } render('Paused. Resume any time.', 'warn'); });
    on('pdl-start', () => startFromFile(false));
    on('pdl-test', () => startFromFile(true));
    // Resume picks up whatever pace is in the boxes now.
    on('pdl-resume', () => { const s = getState(); Object.assign(s, readPace()); s.running = true; s.fails = 0; setState(s); render(`Resuming at ${s.minS}-${s.maxS}s between cases...`); goToForm(); });
    on('pdl-retry', recheckErrors);
    on('pdl-export', exportCsv);
    on('pdl-send', async () => {
      render('Sending to the site...');
      const r = await sendUnsent(false);
      render(r.ok ? (r.sent ? `Sent ${r.sent} case(s) to the Philadelphia pipeline.` : 'Everything is already on the site.') : 'Send failed: ' + r.error, r.ok ? 'ok' : 'error');
    });
    on('pdl-save-site', () => {
      const before = GM_getValue('pdl_server', '');
      const server = document.getElementById('pdl-server').value.trim();
      GM_setValue('pdl_server', server);
      GM_setValue('pdl_token', document.getElementById('pdl-token').value);
      // A different site hasn't seen any of these cases: mark them all unsent,
      // so "Send to site" delivers everything there.
      let note = '';
      if (server !== before) {
        const results = getResults();
        Object.values(results).forEach(r => { delete r.sentAt; delete r.sendError; });
        setResults(results);
        note = ' New site: press "Send to site" to send all cases there.';
      }
      render('Site settings saved.' + note, 'ok');
    });
    on('pdl-clear', () => { if (confirm('Clear all looked-up cases?')) { setResults({}); GM_deleteValue(KEY); render('Cleared.'); } });
  }

  // Half a second at least between cases, about the NJ script's pace. If the court's
  // reCAPTCHA starts failing lookups, raise these; cleanup starts after two consecutive errors.
  function readPace() {
    const minS = Math.max(0.5, parseFloat(document.getElementById('pdl-min').value) || 0.5);
    const maxS = Math.max(minS, parseFloat(document.getElementById('pdl-max').value) || 1.5);
    GM_setValue('pdl_min', minS); GM_setValue('pdl_max', maxS);
    return { minS, maxS };
  }

  async function startFromFile(test) {
    const input = document.getElementById('pdl-file');
    const file = input && input.files && input.files[0];
    if (!file) { render('Choose the Civil Court Listings Results CSV first.', 'error'); return; }
    const skip = document.getElementById('pdl-skip').checked;
    const skipClosed = document.getElementById('pdl-skip-closed').checked;
    GM_setValue('pdl_skip_closed', skipClosed);
    const { minS, maxS } = readPace();
    GM_setValue('pdl_skip', skip);
    let listings;
    try { listings = Core.listingsFromCsv(await file.text()); }
    catch (e) { render(e.message, 'error'); return; }
    const results = getResults();
    const weekAgo = Date.now() - 7 * 86400000;
    // Every case in the file, whatever year it was filed.
    let queue = listings.slice();
    if (skip) queue = queue.filter(l => !(results[l.caseId] && results[l.caseId].at > weekAgo && !results[l.caseId].error));
    // Closed: the last lookup here said so, or the file is an Export CSV whose Stage says so.
    let closedSkipped = 0;
    if (skipClosed) queue = queue.filter(l => {
      const prev = results[l.caseId];
      const closed = /^closed$/i.test(l.stage || '') || !!(prev && !prev.error && /^closed$/i.test(prev.stage || ''));
      if (closed) closedSkipped++;
      return !closed;
    });
    if (test) queue = queue.slice(0, 3);
    const closedNote = closedSkipped ? `, ${closedSkipped} closed skipped` : '';
    if (!queue.length) { render(`Nothing to look up (${listings.length} cases in the file${closedNote}).`, 'warn'); return; }
    setState({ running: true, queue, index: 0, found: 0, missed: 0, errors: 0, fails: 0, minS, maxS });
    render(`Starting ${queue.length} of ${listings.length} cases${closedNote}...`);
    goToForm();
  }

  function goToForm() {
    if (page === 'DOCKET_FORM') { tick(); return; }
    const url = GM_getValue('pdl_form_url', '');
    if (url) location.href = url;
    else render('Open "Display Civil Docket Report" once; the run continues there.', 'warn');
  }

  function finish() {
    const s = getState();
    s.running = false;
    setState(s.suspended || s);
    render(`${s.retry ? 'Re-check complete.' : 'Done.'} Found ${s.found}, not found ${s.missed}, errors ${s.errors}. Click Export CSV.`, 'ok');
  }

  async function recoverErrorRun(s) {
    s.fails = 0;
    s.recoveryId = Date.now();
    setState(s);
    render(`${MAX_FAILS_IN_A_ROW} lookup errors in a row. Waiting for Cookie Cleaner...`, 'warn');
    const cleared = await new Promise(resolve => {
      function complete(ok) {
        clearTimeout(timer);
        document.removeEventListener('njcourts-cookies-cleared', onReply);
        resolve(ok);
      }
      function onReply() {
        const signal = document.getElementById('njcourts-cookie-signal');
        complete(signal?.getAttribute('data-status') === 'done');
      }
      const timer = setTimeout(() => complete(false), 8000);
      document.addEventListener('njcourts-cookies-cleared', onReply);
      document.dispatchEvent(new Event('njcourts-clear-cookies'));
    });
    const current = getState();
    if (!current?.running || current.recoveryId !== s.recoveryId) return;
    delete current.recoveryId;
    current.running = cleared;
    if (cleared) current.cleanups = (current.cleanups || 0) + 1;
    setState(current);
    if (!cleared) {
      render('Paused. Cookie Cleaner did not confirm cleanup. Check extension access to fjdefile.phila.gov or clear site cookies manually, then Resume.', 'error');
      return;
    }
    location.href = GM_getValue('pdl_form_url', '') || location.href;
  }

  async function tick() {
    const s = getState();
    if (!s || !s.running) return;
    if (s.index >= s.queue.length) { finish(); return; }

    if (page === 'DOCKET_FORM') {
      let cur = s.queue[s.index];
      if (s.pending && s.pending === cur.caseId) {
        s.tries = (s.tries || 0) + 1;
        if (s.tries >= MAX_TRIES_PER_CASE) {
          const results = getResults();
          results[cur.caseId] = { caseId: cur.caseId, hearing: cur.hearing, caseType: cur.caseType, plaintiff: cur.caption, error: 'No answer from the court (blank result)', at: Date.now() };
          setResults(results);
          s.errors++; s.index++; s.pending = null; s.tries = 0;
          s.fails = (s.fails || 0) + 1;
          if (s.index < s.queue.length && s.fails >= MAX_FAILS_IN_A_ROW) return recoverErrorRun(s);
          setState(s);
          if (s.index >= s.queue.length) { finish(); return; }
          cur = s.queue[s.index];
        } else {
          setState(s);
        }
      } else if (s.tries) {
        s.tries = 0; setState(s);
      }
      const input = document.querySelector('input[name="case_id"]');
      const form = document.getElementById('docketForm') || (input && input.form);
      const submit = form && form.querySelector('input[type="submit"], button[type="submit"]');
      if (!input || !submit) { render('Cannot find the case number box on this page.', 'error'); return; }
      const delay = rand(s.minS * 1000, s.maxS * 1000);
      render(`Next: ${cur.caseId} in ${(delay / 1000).toFixed(1)}s`);
      await wait(delay);
      const again = getState();
      if (!again?.running || again.runId !== s.runId) return;
      input.focus();
      input.value = cur.caseId;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(rand(150, 400));
      // Remember what was asked, so an answer page at an unexpected address is still read.
      const active = getState();
      if (!active?.running || active.runId !== s.runId) return;
      s.pending = cur.caseId;
      setState(s);
      submit.click();
      setTimeout(() => {
        const st = getState();
        if (st && st.running && st.runId === s.runId && st.pending === cur.caseId) location.href = GM_getValue('pdl_form_url', '') || location.href;
      }, 25000);
      return;
    }

    if (page === 'DOCKET_RESULT' || (page === 'OTHER' && s.pending)) {
      const cur = s.queue[s.index];
      if (s.retry && s.pending !== cur.caseId) return goToForm();
      s.pending = null; s.tries = 0;
      const docket = Core.parseDocketPage(document);
      const results = getResults();
      if (docket.found && docket.caseId === cur.caseId) {
        results[cur.caseId] = Object.assign(Core.summarize(cur, docket), { at: Date.now() });
        s.found++; s.fails = 0;
      } else {
        const msg = docket.message || 'No docket on the page';
        const notFound = docket.unavailable || /no (case|record|data)|not found|invalid case|does not exist|unavailable/i.test(msg);
        results[cur.caseId] = { caseId: cur.caseId, hearing: cur.hearing, caseType: cur.caseType, plaintiff: cur.caption, error: docket.unavailable ? 'Unavailable (sealed or not found)' : notFound ? 'Not found' : msg.slice(0, 200), at: Date.now() };
        if (notFound) { s.missed++; s.fails = 0; }
        else { s.errors++; s.fails = (s.fails || 0) + 1; }
      }
      setResults(results);
      let sendNote = '';
      if (docket.found) {
        const sent = await sendUnsent(false);
        if (getState()?.runId !== s.runId) return;
        sendNote = sent.ok ? ' · on the site' : ' · not sent: ' + sent.error;
      }
      s.index++;
      if (s.index < s.queue.length && s.fails >= MAX_FAILS_IN_A_ROW) return recoverErrorRun(s);
      setState(s);
      render(docket.found ? `${cur.caseId}: ${results[cur.caseId].street || 'no address'}${results[cur.caseId].complaintAmount ? ' · $' + results[cur.caseId].complaintAmount.toLocaleString() : ''}${sendNote}` : `${cur.caseId}: ${results[cur.caseId].error}`, docket.found ? 'ok' : 'warn');
      if (s.index >= s.queue.length) { finish(); return; }
      await wait(rand(150, 400));
      goToForm();
      return;
    }

    if (page === 'MENU') {
      const link = Array.from(document.querySelectorAll('a')).find(a => /zp_dktrpt_setup_idx/.test(a.getAttribute('href') || ''));
      if (link) { await wait(rand(800, 1500)); link.click(); return; }
    }

    if (page === 'DISCLAIMER') {
      render('The session restarted. Click Accept, then "Display Civil Docket Report"; the run continues.', 'warn');
      return;
    }
    render('Open "Display Civil Docket Report"; the run continues there.', 'warn');
  }

  function exportCsv() {
    const rows = Object.values(getResults()).sort((a, b) => String(b.caseId).localeCompare(String(a.caseId)));
    if (!rows.length) { render('Nothing to export yet.', 'warn'); return; }
    const blob = new Blob([Core.toCsv(rows)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `Philadelphia Dockets ${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    render(`Exported ${rows.length} case(s).`, 'ok');
  }

  await wait(400);
  render('');
  tick();
})();
