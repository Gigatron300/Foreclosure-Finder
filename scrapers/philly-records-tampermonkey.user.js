// ==UserScript==
// @name         Philadelphia Records Lookup
// @namespace    http://tampermonkey.net/
// @version      1.14
// @description  Checks each open Philadelphia mortgage on the Department of Records site (payoffs, assignments, the free copy) and sends it to the Philadelphia Pipeline, which reads the amount
// @match        https://epayss.phila-records.com/web/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @grant        GM_openInTab
// @connect      foreclosure-finder.onrender.com
// @connect      localhost
// @run-at       document-idle
// @noframes
// ==/UserScript==

// How it works: you open the Records site, tick the captcha and press I Accept
// yourself. Start asks the Philadelphia Pipeline which mortgages still need a look,
// then for each one, at a human pace, in this tab's own session:
//   1. its Related Documents (satisfaction = paid off, assignments = who holds it now)
//   2. for open ones, the free unofficial copy, which the site reads for the amount.
// The script never answers the captcha. When the site asks for it again, the run
// stops and waits for you.

(function () {
  'use strict';
  if (typeof GM_getValue === 'undefined') return;
  // Only the page itself, not the document viewer embedded in it.
  if (window.top !== window.self) return;

  const VERSION = '1.14';
  // A document known to have a free copy (5709 N 21st St, 2015 PHFA mortgage).
  // Opening its page without a verified session goes through the disclaimer
  // (captcha) and lands back on the document, where the panel shows again.
  const KNOWN_DOC = '52976686';
  // The page the site turned away: opening it goes through the captcha and back to it.
  let verifyPath = '';
  const verifyUrl = () => location.origin + (verifyPath || '/web/document/DOCC' + KNOWN_DOC + '?search=DOCSEARCH1076S1');
  let verifyWhy = '';
  const serverUrl = () => String(GM_getValue('prl_server', 'https://foreclosure-finder.onrender.com')).replace(/\/+$/, '');
  const siteToken = () => String(GM_getValue('prl_token', 'website'));
  const load = (k, d) => { try { const v = GM_getValue(k, null); return v ? JSON.parse(v) : d; } catch (e) { return d; } };
  const save = (k, v) => GM_setValue(k, JSON.stringify(v));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  let running = false, stopAsked = false, lastSite = 0, lastUrl = '', searchPageOpened = false;
  let pagesSinceCaptcha = 0;

  // ---- when the captcha is wanted: tell you, and open its page
  // Sound needs a click on the page first (browser rule): Start or Test unlocks it.
  let audio = null;
  function unlockSound() { try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch (e) {} }
  function chime() {
    if (!audio || !GM_getValue('prl_sound', true)) return;
    try {
      [0, 0.25, 0.5].forEach((t, i) => {
        const o = audio.createOscillator(), g = audio.createGain();
        o.frequency.value = [880, 660, 880][i];
        g.gain.setValueAtTime(0.0001, audio.currentTime + t);
        g.gain.exponentialRampToValueAtTime(0.25, audio.currentTime + t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + t + 0.2);
        o.connect(g); g.connect(audio.destination);
        o.start(audio.currentTime + t); o.stop(audio.currentTime + t + 0.22);
      });
    } catch (e) {}
  }
  // How often the captcha comes back, to see whether it goes by time or by pages.
  function noteCaptcha() {
    const log = load('prl_captchas', []);
    const now = Date.now(), prev = log.length ? log[log.length - 1] : null;
    log.push({ at: now, pages: pagesSinceCaptcha, minutes: prev ? Math.round((now - prev.at) / 60000) : null });
    save('prl_captchas', log.slice(-30));
    pagesSinceCaptcha = 0;
  }
  function captchaPattern() {
    const log = load('prl_captchas', []).filter(x => x.minutes != null && x.minutes < 240);
    if (log.length < 2) return '';
    const avg = k => Math.round(log.reduce((a, x) => a + x[k], 0) / log.length);
    return `Captcha about every ${avg('minutes')} min / ${avg('pages')} pages (last ${log.length})`;
  }
  let captchaTab = null;
  function askForCaptcha() {
    noteCaptcha();
    chime();
    if (GM_getValue('prl_open_tab', true)) {
      try { captchaTab = GM_openInTab(verifyUrl(), { active: true, insert: true }); } catch (e) { captchaTab = null; }
    }
    try {
      GM_notification({
        title: 'Philadelphia Records: captcha needed',
        text: 'Tick "I\'m not a robot" and press I Accept. The lookup carries on by itself.',
        timeout: 60000,
        onclick: () => { try { if (captchaTab && !captchaTab.closed) captchaTab = GM_openInTab(verifyUrl(), { active: true }); else window.focus(); } catch (e) {} }
      });
    } catch (e) {}
  }
  const stats = () => load('prl_stats', { checked: 0, paid: 0, read: 0, amounts: 0, failed: 0 });

  // ---- the Philadelphia Pipeline
  function server(method, path, body, binary) {
    return new Promise(resolve => {
      const url = serverUrl() + '/api/philadelphia/mortgages/' + path + (path.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(siteToken());
      GM_xmlhttpRequest({
        method, url,
        headers: { 'Content-Type': binary ? 'application/pdf' : 'application/json', 'X-Auth-Token': siteToken() },
        data: body == null ? undefined : binary ? body : JSON.stringify(body),
        timeout: 300000,
        onload: r => {
          let out = null;
          try { out = JSON.parse(r.responseText); } catch (e) {}
          resolve(r.status >= 200 && r.status < 300 ? { ok: true, body: out || {} } : { ok: false, status: r.status, error: (out && out.error) || ('HTTP ' + r.status) });
        },
        onerror: () => resolve({ ok: false, error: 'Could not reach ' + serverUrl() }),
        ontimeout: () => resolve({ ok: false, error: 'The pipeline site did not answer in time' })
      });
    });
  }

  // ---- the Records site (same tab, same session), spaced like a person clicking through
  function readPace() {
    let mn = Number(GM_getValue('prl_min', 3)), mx = Number(GM_getValue('prl_max', 6));
    if (!(mn >= 1)) mn = 1;
    if (!(mx >= mn)) mx = mn;
    return { mn, mx };
  }
  // follow: a request the site's own page makes right after the previous one, as part
  // of the same click (the results after a search, the PDF after the viewer opens).
  // Those come half a second or so later; every click waits the full pace.
  async function site(path, binary, headers, form, follow) {
    const { mn, mx } = readPace();
    const gap = follow ? 0.4 + Math.random() * 0.4 : mn + Math.random() * (mx - mn);
    const wait = lastSite + gap * 1000 - Date.now();
    if (wait > 0) await sleep(wait);
    lastSite = Date.now();
    pagesSinceCaptcha++;
    const opts = { credentials: 'include', headers: Object.assign({}, headers || {}) };
    if (form) { opts.method = 'POST'; opts.body = form; opts.headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8'; }
    const resp = await fetch(path, opts);
    lastUrl = resp.url;
    const type = resp.headers.get('content-type') || '';
    // Only a redirect to the disclaimer means the captcha is wanted again (ordinary
    // pages carry captcha code in their layout too, so the text alone proves nothing).
    if (/\/user\/disclaimer/i.test(resp.url)) { verifyPath = path; verifyWhy = path.split('?')[0] + ' was sent to the disclaimer'; return { verify: true }; }
    if (binary && /pdf/i.test(type)) return { ok: resp.ok, status: resp.status, data: await resp.arrayBuffer() };
    const text = await resp.text();
    if (binary) return { ok: resp.ok, status: resp.status, data: new TextEncoder().encode(text).buffer };
    return { ok: resp.ok, status: resp.status, text };
  }
  const isPdf = buf => buf && buf.byteLength > 5 && String.fromCharCode.apply(null, new Uint8Array(buf.slice(0, 5))) === '%PDF-';

  // The site's own ID for a document. Older ones are "DOCC" + the document number;
  // newer ones (about 2016 on) have IDs like DOC828S4890, found by searching the
  // document number on the search form, as you would by hand.
  const AJAX = { ajaxRequest: 'true', 'X-Requested-With': 'XMLHttpRequest' };
  const NEW_NUMBERS_FROM = 53000000;
  // Scans the pipeline may have waiting to be read before the script waits for it.
  const MAX_BEHIND = 4;
  // (v1.7 saved wrong IDs under prl_ids; this starts a fresh list.)
  const ids = load('prl_ids2', {});
  const isErrorPage = t => /An error has occurred/i.test(String(t || ''));
  async function searchId(doc) {
    const fields = ['field_DocumentNumberID=' + encodeURIComponent(doc), 'field_RecordingDateID_DOT_StartDate=', 'field_RecordingDateID_DOT_EndDate=',
      'field_BothNamesID-containsInput=Contains+Any', 'field_BothNamesID=', 'field_GrantorID-containsInput=Contains+Any', 'field_GrantorID=',
      'field_GranteeID-containsInput=Contains+Any', 'field_GranteeID=', 'field_NotaryNameID-containsInput=Contains+Any', 'field_NotaryNameID=',
      'field_SitusID_DOT_HouseNumber=', 'field_SitusID_DOT_Extent=', 'field_SitusID_DOT_Suffix=', 'field_SitusID_DOT_DirectionSuffix=',
      'field_SitusID_DOT_StreetName=', 'field_SitusID_DOT_Designation=', 'field_SitusID_DOT_Direction=',
      'field_selfservice_documentTypes-containsInput=Contains+Any', 'field_selfservice_documentTypes=', 'field_UseAdvancedSearch='].join('&');
    // Open the search form once per run, as you would before typing a number.
    if (!searchPageOpened) {
      const sp = await site('/web/search/DOCSEARCH1076S1', false);
      if (sp.verify) return sp;
      searchPageOpened = true;
    }
    const p = await site('/web/searchPost/DOCSEARCH1076S1', false, Object.assign({ Accept: 'application/json, text/javascript, */*; q=0.01' }, AJAX), fields);
    if (p.verify) return p;
    const postUrl = lastUrl;
    const res = await site('/web/searchResults/DOCSEARCH1076S1?page=1&_=' + Date.now(), false, AJAX, null, true);
    if (res.verify) return res;
    // The results must be for this number: take the ID nearest to where the number appears.
    const text = String(res.text || '');
    const at = text.indexOf(String(doc));
    if (at < 0) {
      const clean = t => String(t || '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const said = clean(p.text).slice(0, 140) || '(empty)';
      const shown = clean(text).slice(0, 140) || '(empty)';
      return { searchFailed: true, detail: `Search for ${doc} did not return it. Search: HTTP ${p.status} at ${postUrl.replace(location.origin, '')}: ${said} | Results: ${shown}` };
    }
    let best = null;
    for (const m of text.matchAll(/DOC(?:\d+S\d+|C\d+)\b/g)) {
      const d = Math.abs(m.index - at);
      if (!best || d < best.d) best = { id: m[0], d };
    }
    return best ? { id: best.id } : { none: true };
  }
  // { id } or { verify } or { none }
  async function docIdFor(doc) {
    if (ids[doc]) return { id: ids[doc] };
    if (Number(doc) < NEW_NUMBERS_FROM) return { id: 'DOCC' + doc };
    const r = await searchId(doc);
    if (r.id) { ids[doc] = r.id; save('prl_ids2', ids); }
    return r;
  }
  // After a DOCC page errors for an older number, search for its real ID once.
  async function researchId(doc) {
    const r = await searchId(doc);
    if (r.id && r.id !== 'DOCC' + doc) { ids[doc] = r.id; save('prl_ids2', ids); return r; }
    return r.verify || r.searchFailed ? r : { none: true };
  }

  // The free copy, the way the site's own viewer gets it: the viewer page names the
  // copy's file (the site makes it on that request), then the file is fetched.
  async function freeCopy(doc, id) {
    // Asked the way the site's own page asks for it (its jQuery calls send these headers).
    const v = await site(`/web/document-image-pdfjs/${id}/${doc}.pdf?allowDownload=true&index=1`, false, AJAX);
    if (v.verify) return v;
    const m = String(v.text || '').match(/[?&]file=([^'"&\s]+)/);
    if (!m) {
      const page = String(v.text || '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ');
      const err = page.match(/An error has occurred[^<]*|not available[^<]*/i);
      const said = err ? err[0].trim() : page.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
      return { blank: true, detail: said ? 'viewer said: ' + said : 'viewer named no file (HTTP ' + v.status + ')' };
    }
    const file = decodeURIComponent(m[1]);
    let r = await site(file, true, null, null, true);
    if (r.verify) return r;
    if (!isPdf(r.data)) {
      await sleep(4000);   // a big document can take a moment to be made
      r = await site(file, true);
      if (r.verify) return r;
    }
    if (isPdf(r.data)) return { pdf: r.data };
    const size = r.data ? r.data.byteLength : 0;
    return { blank: true, detail: size ? size + ' bytes, not a PDF' : 'empty answer' };
  }
  // When a copy comes back empty: is it this document, or the session? A document
  // known to have a copy answers that.
  // 'ok', 'verify' (sent to the disclaimer) or 'failed' (no copy, no captcha asked for).
  async function sessionGivesCopies() {
    const r = await site(`/web/document/servepdf/DEGRADED-DOCC${KNOWN_DOC}.1.pdf/${KNOWN_DOC}.pdf?index=1`, true);
    if (r.verify) return 'verify';
    return isPdf(r.data) ? 'ok' : 'failed';
  }

  // ---- the run
  async function run(testCount) {
    if (running) return;
    running = true; stopAsked = false; searchPageOpened = false;
    GM_setValue('prl_running', true);
    let done = 0, noCopyInARow = 0;
    const st = stats();
    const finish = (msg, tone) => {
      running = false; GM_setValue('prl_running', false); save('prl_stats', st); render(msg, tone);
      if (msg === 'VERIFY') { waitForCaptcha(); askForCaptcha(); }
    };
    try {
      for (;;) {
        render('Asking the pipeline for the next mortgages…');
        const q = await server('GET', 'queue?limit=20');
        if (!q.ok) return finish('Pipeline: ' + q.error, 'error');
        const items = q.body.items || [];
        const tot = await server('GET', 'status');
        if (tot.ok && tot.body.totals) { st.amounts = tot.body.totals.amounts; save('prl_stats', st); }
        if (!items.length) return finish(`All done. Nothing left to look up.`, 'ok');
        let progressed = false;
        for (const it of items) {
          if (stopAsked) return finish('Paused. Press Start to carry on.', 'warn');
          render(`Mortgage ${it.doc} (OPA ${it.parcel}) · ${q.body.remaining} left`);
          let needCopy = it.needCopy;
          let idr = await docIdFor(it.doc);
          if (idr.verify) return finish('VERIFY', 'warn');
          if (idr.searchFailed) return finish(idr.detail, 'error');
          if (idr.none) {
            await server('POST', 'copy-failed', { doc: it.doc, error: 'Not found by document number on the Records site' });
            st.failed++; progressed = true; continue;
          }
          let id = idr.id;
          if (it.needRelated) {
            let r = await site(`/web/document/relatedDocuments/${id}`, false);
            if (r.verify) return finish('VERIFY', 'warn');
            if (isErrorPage(r.text) && id === 'DOCC' + it.doc) {
              const again = await researchId(it.doc);
              if (again.verify) return finish('VERIFY', 'warn');
              if (again.searchFailed) return finish(again.detail, 'error');
              if (again.id) { id = again.id; r = await site(`/web/document/relatedDocuments/${id}`, false); if (r.verify) return finish('VERIFY', 'warn'); }
            }
            if (!r.ok || isErrorPage(r.text)) { st.failed++; continue; }
            const res = await server('POST', 'related', { doc: it.doc, html: r.text });
            if (!res.ok && res.status === 400) { st.failed++; continue; }
            if (!res.ok) return finish('Pipeline: ' + res.error, 'error');
            progressed = true;
            st.checked++;
            if (res.body.status === 'paid') st.paid++;
            needCopy = res.body.needCopy;
          }
          if (needCopy) {
            const c = await freeCopy(it.doc, id);
            if (c.verify) return finish('VERIFY', 'warn');
            if (c.blank) {
              // Two in a row: check the session on a document known to have a copy.
              if (++noCopyInARow >= 2) {
                render(`No copy for ${it.doc} (${c.detail}); checking the session…`);
                const session = await sessionGivesCopies();
                if (session === 'verify') return finish('VERIFY', 'warn');
                // No captcha asked for, but no copies either: the site may be having
                // trouble. Stop without marking this document, so it is tried again.
                if (session === 'failed') return finish(`No copy for ${it.doc} (${c.detail}), and none for the test document either, though the site did not ask for the captcha. The Records site may be having trouble: try Start again in a few minutes.`, 'error');
              }
              // The session is fine, so this document just has no free copy.
              await server('POST', 'copy-failed', { doc: it.doc, error: 'The Records site gave no free copy (' + c.detail + ')' });
              if (noCopyInARow >= 2) noCopyInARow = 0;
              st.failed++; progressed = true;
              save('prl_stats', st);
              continue;
            }
            noCopyInARow = 0;
            // The pipeline reads the scan in the background; this goes on to the next mortgage.
            // If it falls more than a few scans behind, wait for it to catch up.
            const res = await server('POST', 'copy?background=1&doc=' + encodeURIComponent(it.doc), new Blob([c.pdf], { type: 'application/pdf' }), true);
            if (!res.ok) return finish('Pipeline: ' + res.error, 'error');
            progressed = true;
            st.read++;
            let behind = res.body.reading || 0;
            while (behind > MAX_BEHIND && !stopAsked) {
              render(`Waiting for the pipeline to read ${behind} scans… · ${q.body.remaining} left`);
              await sleep(10000);
              const s2 = await server('GET', 'status');
              if (!s2.ok) break;
              behind = s2.body.reading || 0;
              if (s2.body.totals) st.amounts = s2.body.totals.amounts;
            }
          }
          save('prl_stats', st);
          if (testCount && ++done >= testCount) return finish(`Test done: ${done} mortgage(s). Check the cards, then press Start for the rest.`, 'ok');
        }
        if (!progressed) return finish('No progress on the last batch; stopped so it does not loop. Try again later.', 'error');
      }
    } catch (e) {
      finish('Stopped: ' + e.message, 'error');
    }
  }

  // ---- panel
  function render(msg, tone) {
    let el = document.getElementById('prl-panel');
    if (!el) {
      el = document.createElement('div');
      el.id = 'prl-panel';
      el.style.cssText = 'position:fixed;top:10px;right:10px;width:340px;z-index:99999;background:#0f172a;color:#e2e8f0;border-radius:12px;padding:14px;font:13px system-ui,sans-serif;box-shadow:0 8px 32px rgba(0,0,0,.6);border:1px solid #334155;';
      document.body.appendChild(el);
    }
    const s = stats();
    const btn = (id, label, bg) => `<button id="${id}" style="padding:7px 10px;margin:3px 4px 3px 0;border:none;border-radius:6px;cursor:pointer;background:${bg};color:#fff;font-weight:600">${label}</button>`;
    const color = { error: '#f87171', ok: '#4ade80', warn: '#fbbf24' }[tone] || '#93c5fd';
    const verify = msg === 'VERIFY';
    const { mn, mx } = readPace();
    const input = 'width:45px;background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:4px;padding:2px 4px';
    el.innerHTML = `<div style="font-weight:700;color:#38bdf8;font-size:15px;margin-bottom:6px">Philadelphia Records Lookup v${VERSION}</div>
      ${captchaPattern() ? '<div style="color:#64748b;font-size:11px;margin-bottom:2px">' + esc(captchaPattern()) + '</div>' : ''}
      <div style="color:#94a3b8">Checked ${s.checked} · paid off ${s.paid} · copies read ${s.read} · amounts ${s.amounts} (all)${s.failed ? ' · no copy ' + s.failed : ''}</div>
      ${running ? btn('prl-pause', 'Pause', '#b45309') : `
        <label style="display:block;margin:6px 0 4px">Seconds between pages <input id="prl-min" type="number" step="0.5" min="1" value="${esc(mn)}" style="${input}"> to <input id="prl-max" type="number" step="0.5" min="1" value="${esc(mx)}" style="${input}"></label>
        <div>${btn('prl-start', 'Start', '#2563eb')}${btn('prl-test', 'Test (3)', '#475569')}</div>
        <details style="margin-top:6px;color:#94a3b8"><summary style="cursor:pointer">Site settings</summary>
          <label style="display:block;margin:4px 0">Site <input id="prl-server" value="${esc(serverUrl())}" style="width:100%;background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:4px;padding:2px 4px"></label>
          <label style="display:block;margin:4px 0">Site password <input id="prl-token" type="password" value="${esc(siteToken())}" style="width:100%;background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:4px;padding:2px 4px"></label>
          <label style="display:block;margin:4px 0"><input id="prl-sound" type="checkbox" ${GM_getValue('prl_sound', true) ? 'checked' : ''}> Sound when the captcha is wanted</label>
          <label style="display:block;margin:4px 0"><input id="prl-open" type="checkbox" ${GM_getValue('prl_open_tab', true) ? 'checked' : ''}> Open the captcha page by itself (closed again when done)</label>
          ${btn('prl-save', 'Save', '#334155')}${btn('prl-reset', 'Reset counts', '#7f1d1d')}
        </details>`}
      <div style="margin-top:8px;padding:7px;background:#1e293b;border-radius:6px;color:${verify ? '#fbbf24' : color};min-height:18px">${verify
        ? `The Records site wants its captcha. <a href="${esc(verifyUrl())}" target="_blank" style="color:#38bdf8;font-weight:700">Open the captcha page</a>${GM_getValue('prl_open_tab', true) ? ' (it should have opened in a new tab)' : ' (new tab)'}, tick "I'm not a robot" and press I Accept. This tab notices within a minute or so, closes that tab and carries on (or press Start).${verifyWhy ? '<div style="color:#94a3b8;font-size:11px;margin-top:4px">Why: ' + esc(verifyWhy) + '</div>' : ''}`
        : esc(msg || (running ? '' : 'Press Start. If the Records site wants its captcha first, this box will link to it.'))}</div>`;
    const on = (id, fn) => { const b = document.getElementById(id); if (b) b.addEventListener('click', fn); };
    const keepPace = () => {
      const a = document.getElementById('prl-min'), b = document.getElementById('prl-max');
      if (a && b) { GM_setValue('prl_min', Math.max(1, Number(a.value) || 2)); GM_setValue('prl_max', Math.max(Number(a.value) || 2, Number(b.value) || 4)); }
    };
    on('prl-start', () => { unlockSound(); stopWaiting(); keepPace(); run(0); });
    on('prl-test', () => { unlockSound(); stopWaiting(); keepPace(); run(3); });
    on('prl-pause', () => { stopAsked = true; render('Pausing after this mortgage…', 'warn'); });
    on('prl-save', () => {
      GM_setValue('prl_server', document.getElementById('prl-server').value.trim()); GM_setValue('prl_token', document.getElementById('prl-token').value);
      GM_setValue('prl_sound', document.getElementById('prl-sound').checked); GM_setValue('prl_open_tab', document.getElementById('prl-open').checked);
      render('Site settings saved.', 'ok');
    });
    on('prl-reset', () => { save('prl_stats', { checked: 0, paid: 0, read: 0, amounts: 0, failed: 0 }); render('Counts reset.'); });
  }

  // After a VERIFY stop: once you've done the captcha in the other tab, carry on without
  // a refresh. Checks one page when you come back to this tab, and every 20 seconds
  // meanwhile, even with the tab in the background (Chrome may stretch that to once a
  // minute), for up to 30 minutes.
  let captchaTimer = null, captchaChecks = 0, checking = false;
  async function captchaDone() {
    if (running || !captchaTimer || checking) return;
    if (++captchaChecks > 90) { stopWaiting(); render('Stopped waiting for the captcha after 30 minutes. Do it, then press Start.', 'warn'); return; }
    checking = true;
    try {
      const resp = await fetch('/web/document/DOCC' + KNOWN_DOC + '?search=DOCSEARCH1076S1', { credentials: 'include' });
      if (/\/user\/disclaimer/i.test(resp.url) || !resp.ok) return;
    } catch (e) { return; }
    finally { checking = false; }
    stopWaiting();
    try { if (captchaTab && !captchaTab.closed) captchaTab.close(); } catch (e) {}
    captchaTab = null;
    run(0);
  }
  function stopWaiting() {
    if (captchaTimer) clearInterval(captchaTimer);
    captchaTimer = null;
    window.removeEventListener('focus', captchaDone);
    document.removeEventListener('visibilitychange', captchaDone);
  }
  function waitForCaptcha() {
    stopWaiting();
    captchaChecks = 0;
    captchaTimer = setInterval(captchaDone, 20000);
    window.addEventListener('focus', captchaDone);
    document.addEventListener('visibilitychange', captchaDone);
  }

  // The disclaimer page is left alone so you can tick the captcha; the panel shows everywhere else.
  if (/\/user\/disclaimer/i.test(location.pathname) || document.getElementById('submitDisclaimerAccept')) return;
  render();
  // A run that was going when the page reloaded carries on.
  if (GM_getValue('prl_running', false)) run(0);
})();
