// Jumps between the NJ Pipeline and a county's Log without piling up tabs.
//
// "Open card" (log -> Pipeline) and "In Log" (Pipeline -> log) first ask any open
// tab of the other page, over a BroadcastChannel, to show the property itself. If
// one answers, no new tab opens: that tab pins the card / opens the property, and
// its title gets a "● " until it's looked at. Browsers only let a tab switch to a
// tab it's connected to (one it opened, or the one that opened it), so a tab opened
// by hand gets a short notice here instead.
// If no tab answers, one named tab is opened and reused from then on.
//
// Each county has its own channel ("camden-nav", "burlington-nav") and its own Log
// tab ("camden-log", "burlington-log"). There is one Pipeline tab for both counties
// ("nj-pipeline"): it listens on both channels (registerAll), so "Open card" from
// either Log lands on it. CamdenNav is this page's county; CamdenNav.forCounty(k)
// is another county's (the NJ Pipeline uses it to open the right Log).
(function () {
    var PATH = location.pathname.replace(/\/+$/, '');
    var PAGE_COUNTY = PATH.indexOf('/burlington') === 0 ? 'burlington' : 'camden';
    var COUNTY_NAME = { camden: 'Camden', burlington: 'Burlington' };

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

    // The window name of a target's tab: one Pipeline, one Log per county.
    function tabName(prefix, target) { return target === 'pipeline' ? 'nj-pipeline' : prefix + '-' + target; }
    var refs = {};          // tabs this page opened, by window name, so they can be focused

    function makeNav(PREFIX) {
        var ch = typeof BroadcastChannel === 'function' ? new BroadcastChannel(PREFIX + '-nav') : null;
        var LABEL = { pipeline: 'NJ Pipeline', log: COUNTY_NAME[PREFIX] + ' Log' };
        var myTarget = null;
        var handler = null;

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
            var name = tabName(PREFIX, target);
            var ref = refs[name];
            if (ref && !ref.closed) return true;
            try { if (window.opener && !window.opener.closed && window.opener.name === name) return true; } catch (e) {}
            try { return sessionStorage.getItem('navOpened-' + name) === '1'; } catch (e) { return false; }
        }
        // Brings the named tab forward without reloading it. If the browser can't find
        // it after all, the blank tab it made is closed again and we report failure.
        function bringForward(target) {
            var name = tabName(PREFIX, target);
            var w = null;
            try { w = window.open('', name); } catch (e) { w = null; }
            if (!w || w === window) return false;
            var blank = false;
            try { blank = w.location.href === 'about:blank'; } catch (e) { blank = false; }
            if (blank) { try { w.close(); } catch (e) {} return false; }
            try { w.focus(); } catch (e) {}
            refs[name] = w;
            return true;
        }
        function openNamed(target, url) {
            var name = tabName(PREFIX, target);
            refs[name] = window.open(url, name);
            try { sessionStorage.setItem('navOpened-' + name, '1'); } catch (e) {}
        }

        // Opens (or switches to) the other page's own tab, keeping the two connected.
        function go(target, url) {
            if (connected(target) && bringForward(target)) return;
            openNamed(target, url);
        }

        return {
            // This page answers requests for `target` ('pipeline' or 'log'); fn returns
            // false when it can't show the property (e.g. not signed in yet).
            register: function (target, fn) {
                myTarget = target;
                handler = fn;
                try { window.name = tabName(PREFIX, target); } catch (e) {}
            },
            go: go,
            open: function (target, payload, url) {
                if (!ch) { openNamed(target, url); return; }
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
                    openNamed(target, url);
                }, 250);
            }
        };
    }

    var navs = { camden: makeNav('camden'), burlington: makeNav('burlington') };

    // The top nav's Log links (on a Pipeline page) and "NJ Pipeline" (on a Log) open
    // the other page in its own tab instead of replacing this one, so the two tabs
    // are always connected and can switch to each other.
    var NAV_TARGETS = {
        '/camden-log.html': ['camden', 'log'],
        '/burlington-log': ['burlington', 'log'],
        '/nj-pipeline': [null, 'pipeline']
    };
    var PAGE_TARGET = {
        '/camden-log.html': 'log', '/burlington-log': 'log',
        '/nj-pipeline': 'pipeline', '/camden-track': 'pipeline', '/burlington-track': 'pipeline'
    };
    document.addEventListener('click', function (e) {
        var a = e.target.closest && e.target.closest('.nav-links a[href]');
        if (!a || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        var path = a.getAttribute('href');
        var hit = NAV_TARGETS[path];
        var here = PAGE_TARGET[PATH];
        // Only a jump between a Pipeline page and a Log; Track -> NJ Pipeline stays normal.
        if (!hit || !here || hit[1] === here) return;
        e.preventDefault();
        navs[hit[0] || PAGE_COUNTY].go(hit[1], path);
    }, true);

    var own = navs[PAGE_COUNTY];
    window.CamdenNav = {
        register: own.register,
        go: own.go,
        open: own.open,
        forCounty: function (k) { return navs[k] || own; },
        // The NJ Pipeline answers both counties' Logs.
        registerAll: function (target, fn) {
            Object.keys(navs).forEach(function (k) { navs[k].register(target, fn); });
        }
    };
})();

// CivilView only serves a sale's detail page to a browser session that has opened
// the county's search page first; a cold link lands on its county index
// (/Home/Index?aspxerrorpath=/Sales/SaleDetails). So a click on a detail link opens
// the county's search page in a new tab, then moves that tab to the detail page once
// the session cookie is set.
(function () {
    // CivilView county: the card's county on the NJ Pipeline (data-county), else the
    // page's: Burlington (3) on the Burlington pages, otherwise Camden (1).
    var CIVILVIEW_ID = { camden: 1, burlington: 3 };
    var PAGE_COUNTY = location.pathname.indexOf('/burlington') === 0 ? 'burlington' : 'camden';
    document.addEventListener('click', function (e) {
        if (e.button !== 0 || !e.target.closest) return;
        var a = e.target.closest('a[href*="salesweb.civilview.com/Sales/SaleDetails"]');
        if (!a) return;
        e.preventDefault();
        e.stopPropagation();
        var holder = a.closest('[data-county]');
        var county = holder && CIVILVIEW_ID[holder.getAttribute('data-county')] ? holder.getAttribute('data-county') : PAGE_COUNTY;
        var search = 'https://salesweb.civilview.com/Sales/SalesSearch?countyId=' + CIVILVIEW_ID[county];
        var tab = 'civilview-' + county;
        // One named tab per county, reused by every click. Both steps target it by name
        // so the detail page lands in the same tab that just opened the search page.
        // (Clearing w.opener would stop this page from steering that tab.)
        var href = a.href;
        var w = window.open(search, tab);
        if (!w) { window.location.href = href; return; } // popup blocked: use this tab
        setTimeout(function () { window.open(href, tab); }, 3000);
    }, true);
})();
