// Jumps between the Camden Pipeline and the Camden Log without piling up tabs.
//
// "Open card" (log -> Pipeline) and "In Log" (Pipeline -> log) first ask any open
// tab of the other page, over a BroadcastChannel, to show the property itself. If
// one answers, no new tab opens: that tab pins the card / opens the property, and
// its title gets a "● " until it's looked at. Browsers only let a tab switch to a
// tab it's connected to (one it opened, or the one that opened it), so a tab opened
// by hand gets a short notice here instead.
// If no tab answers, one named tab is opened and reused from then on.
(function () {
    // Camden and Burlington each pair their own Pipeline and Log tabs.
    var PREFIX = location.pathname.indexOf('/burlington') === 0 ? 'burlington' : 'camden';
    var COUNTY_NAME = PREFIX === 'burlington' ? 'Burlington' : 'Camden';
    var ch = typeof BroadcastChannel === 'function' ? new BroadcastChannel(PREFIX + '-nav') : null;
    var LABEL = { pipeline: COUNTY_NAME + ' Pipeline', log: COUNTY_NAME + ' Log' };
    var refs = {};          // tabs this page opened, by target, so they can be focused
    var myTarget = null;
    var handler = null;

    function notice(text) {
        var el = document.createElement('div');
        el.textContent = text;
        el.setAttribute('role', 'status');
        el.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#232323;color:#fff;' +
            'padding:10px 16px;border-radius:10px;font:13px/1.4 system-ui,sans-serif;z-index:5000;box-shadow:0 8px 24px rgba(0,0,0,.25);';
        document.body.appendChild(el);
        setTimeout(function () { el.remove(); }, 3500);
    }

    function flashTitle() {
        var base = document.title.replace(/^● /, '');
        document.title = '● ' + base;
        function clear() {
            document.title = base;
            document.removeEventListener('visibilitychange', onVis);
        }
        function onVis() { if (!document.hidden) clear(); }
        document.addEventListener('visibilitychange', onVis);
        setTimeout(clear, 20000);
    }

    if (ch) {
        ch.onmessage = function (e) {
            var m = e.data || {};
            if (m.type !== 'nav' || m.target !== myTarget || !handler) return;
            var ok = false;
            try { ok = handler(m.payload || {}) !== false; } catch (err) { ok = false; }
            if (!ok) return;
            ch.postMessage({ type: 'nav-ok', reqId: m.reqId });
            if (document.hidden) flashTitle();
        };
    }

    // A tab may switch to another tab it's connected to: one it opened, or the one
    // that opened it. Unconnected tabs (both opened by hand) can't, by browser rule.
    function connected(target) {
        var name = PREFIX + '-' + target;
        var ref = refs[target];
        if (ref && !ref.closed) return true;
        try { if (window.opener && !window.opener.closed && window.opener.name === name) return true; } catch (e) {}
        try { return sessionStorage.getItem(PREFIX + 'NavOpened-' + target) === '1'; } catch (e) { return false; }
    }
    // Brings the named tab forward without reloading it. If the browser can't find
    // it after all, the blank tab it made is closed again and we report failure.
    function bringForward(target) {
        var name = PREFIX + '-' + target;
        var w = null;
        try { w = window.open('', name); } catch (e) { w = null; }
        if (!w || w === window) return false;
        var blank = false;
        try { blank = w.location.href === 'about:blank'; } catch (e) { blank = false; }
        if (blank) { try { w.close(); } catch (e) {} return false; }
        try { w.focus(); } catch (e) {}
        refs[target] = w;
        return true;
    }

    // Opens (or switches to) the other page's own tab, keeping the two connected.
    function go(target, url) {
        if (connected(target) && bringForward(target)) return;
        refs[target] = window.open(url, PREFIX + '-' + target);
        try { sessionStorage.setItem(PREFIX + 'NavOpened-' + target, '1'); } catch (e) {}
    }

    // The top nav's "Camden Log" (on the Pipeline) and "Camden Pipeline" (on the log)
    // open the other page in its own tab instead of replacing this one, so the two
    // tabs are always connected and can switch to each other.
    var NAV_TARGETS = PREFIX === 'burlington'
        ? { '/burlington-log': 'log', '/burlington.html': 'pipeline' }
        : { '/camden-log.html': 'log', '/camden.html': 'pipeline' };
    var PAGE_TARGET = PREFIX === 'burlington'
        ? { '/burlington-log': 'log', '/burlington.html': 'pipeline', '/burlington-track': 'pipeline' }
        : { '/camden-log.html': 'log', '/camden.html': 'pipeline', '/camden-track': 'pipeline' };
    document.addEventListener('click', function (e) {
        var a = e.target.closest && e.target.closest('.nav-links a[href]');
        if (!a || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        var path = a.getAttribute('href');
        var target = NAV_TARGETS[path];
        var here = PAGE_TARGET[location.pathname.replace(/\/+$/, '')];
        // Only a jump between the two pages; Camden Track -> Camden Pipeline stays normal.
        if (!target || !here || target === here) return;
        e.preventDefault();
        go(target, path);
    }, true);

    window.CamdenNav = {
        // This page answers requests for `target` ('pipeline' or 'log'); fn returns
        // false when it can't show the property (e.g. not signed in yet).
        register: function (target, fn) {
            myTarget = target;
            handler = fn;
            try { window.name = PREFIX + '-' + target; } catch (e) {}
        },
        go: go,
        open: function (target, payload, url) {
            var name = PREFIX + '-' + target;
            if (!ch) { refs[target] = window.open(url, name); return; }
            var reqId = Math.random().toString(36).slice(2);
            var answered = false;
            function onMsg(e) { if (e.data && e.data.type === 'nav-ok' && e.data.reqId === reqId) answered = true; }
            ch.addEventListener('message', onMsg);
            ch.postMessage({ type: 'nav', target: target, payload: payload, reqId: reqId });
            setTimeout(function () {
                ch.removeEventListener('message', onMsg);
                if (answered) {
                    if (connected(target) && bringForward(target)) return;
                    notice('Shown in your open ' + LABEL[target] + ' tab — click over to it');
                    return;
                }
                refs[target] = window.open(url, name);
                try { sessionStorage.setItem(PREFIX + 'NavOpened-' + target, '1'); } catch (e) {}
            }, 250);
        }
    };
})();

// CivilView only serves a sale's detail page to a browser session that has opened
// the county's search page first; a cold link lands on its county index
// (/Home/Index?aspxerrorpath=/Sales/SaleDetails). So a click on a detail link opens
// the Camden search page in a new tab, then moves that tab to the detail page once
// the session cookie is set.
(function () {
    // CivilView county: Burlington (3) on the Burlington pages, otherwise Camden (1).
    var BURLINGTON = location.pathname.indexOf('/burlington') === 0;
    var SEARCH = 'https://salesweb.civilview.com/Sales/SalesSearch?countyId=' + (BURLINGTON ? 3 : 1);
    var TAB = BURLINGTON ? 'civilview-burlington' : 'civilview-camden';
    document.addEventListener('click', function (e) {
        if (e.button !== 0 || !e.target.closest) return;
        var a = e.target.closest('a[href*="salesweb.civilview.com/Sales/SaleDetails"]');
        if (!a) return;
        e.preventDefault();
        e.stopPropagation();
        // One named tab, reused by every click. Both steps target it by name so the
        // detail page lands in the same tab that just opened the search page.
        // (Clearing w.opener would stop this page from steering that tab.)
        var href = a.href;
        var w = window.open(SEARCH, TAB);
        if (!w) { window.location.href = href; return; } // popup blocked: use this tab
        setTimeout(function () { window.open(href, TAB); }, 3000);
    }, true);
})();
