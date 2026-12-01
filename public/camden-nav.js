// Jumps between the Camden Pipeline and the Camden Log without piling up tabs.
//
// "Open card" (log -> Pipeline) and "In Log" (Pipeline -> log) first ask any open
// tab of the other page, over a BroadcastChannel, to show the property itself. If
// one answers, no new tab opens: that tab pins the card / opens the property, and
// its title gets a "● " until it's looked at. Browsers only let a page bring forward
// a tab it opened itself, so a tab opened by hand gets a short notice here instead.
// If no tab answers, one named tab is opened and reused from then on.
(function () {
    var ch = typeof BroadcastChannel === 'function' ? new BroadcastChannel('camden-nav') : null;
    var LABEL = { pipeline: 'Camden Pipeline', log: 'Camden Log' };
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

    window.CamdenNav = {
        // This page answers requests for `target` ('pipeline' or 'log'); fn returns
        // false when it can't show the property (e.g. not signed in yet).
        register: function (target, fn) {
            myTarget = target;
            handler = fn;
            try { window.name = 'camden-' + target; } catch (e) {}
        },
        open: function (target, payload, url) {
            var name = 'camden-' + target;
            if (!ch) { refs[target] = window.open(url, name); return; }
            var reqId = Math.random().toString(36).slice(2);
            var answered = false;
            function onMsg(e) { if (e.data && e.data.type === 'nav-ok' && e.data.reqId === reqId) answered = true; }
            ch.addEventListener('message', onMsg);
            ch.postMessage({ type: 'nav', target: target, payload: payload, reqId: reqId });
            setTimeout(function () {
                ch.removeEventListener('message', onMsg);
                if (answered) {
                    var ref = refs[target];
                    if (ref && !ref.closed) { try { ref.focus(); return; } catch (e) {} }
                    notice('Shown in your open ' + LABEL[target] + ' tab');
                    return;
                }
                refs[target] = window.open(url, name);
            }, 250);
        }
    };
})();
