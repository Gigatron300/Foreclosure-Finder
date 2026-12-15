// Groups the header tabs into county dropdowns, shared by every page:
//   Sheriff Sales | Montgomery County ▾ | NJ Pipeline | Camden County ▾ | Burlington County ▾ | Philadelphia Pipeline ▾
// The existing <a> tabs are moved into the menus, not copied, so everything
// that already works on them keeps working: nav-access.js hiding tabs a
// password can't open, the Camden tab reuse in camden-nav.js, and pages that
// set .active on the current tab.
(function () {
    var GROUPS = [
        { label: 'Montgomery County', match: /^\/(pipeline\.html|montco-track|montco-analyzer\.html)/ },
        // NJ Pipeline (/nj-pipeline, Camden and Burlington together) stays a top-level tab.
        { label: 'Camden County', match: /^\/(camden-track|camden-log\.html)/ },
        { label: 'Burlington County', match: /^\/(burlington-track|burlington-log)/ },
        // Philadelphia's Track and Log sit under its Pipeline.
        { label: 'Philadelphia Pipeline', match: /^\/philadelphia-(pipeline|track|log)/ }
    ];

    function build() {
        var nav = document.querySelector('header .nav-links');
        if (!nav || nav.dataset.grouped) return;
        nav.dataset.grouped = '1';

        var links = Array.prototype.slice.call(nav.querySelectorAll(':scope > a[href]'));
        var groups = [];
        GROUPS.forEach(function (g) {
            var members = links.filter(function (a) { return g.match.test(a.getAttribute('href')); });
            if (!members.length) return;

            var wrap = document.createElement('div');
            wrap.className = 'nav-group';
            var toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.className = 'nav-group-toggle';
            toggle.setAttribute('aria-haspopup', 'true');
            toggle.setAttribute('aria-expanded', 'false');
            toggle.innerHTML = g.label + ' <span class="nav-caret" aria-hidden="true">&#9662;</span>';
            var menu = document.createElement('div');
            menu.className = 'nav-menu';
            menu.setAttribute('role', 'menu');

            nav.insertBefore(wrap, members[0]);
            wrap.appendChild(toggle);
            wrap.appendChild(menu);
            members.forEach(function (a) { menu.appendChild(a); });

            toggle.addEventListener('click', function (e) {
                e.stopPropagation();
                var open = !wrap.classList.contains('open');
                closeAll();
                wrap.classList.toggle('open', open);
                toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
            });
            groups.push(wrap);
        });

        function closeAll() {
            groups.forEach(function (w) {
                w.classList.remove('open');
                w.querySelector('.nav-group-toggle').setAttribute('aria-expanded', 'false');
            });
        }
        document.addEventListener('click', closeAll);
        document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeAll(); });

        // A group is underlined when it holds the current page, and hidden when the
        // password can't open any of its tabs (nav-access.js hides those links).
        function refresh() {
            groups.forEach(function (w) {
                var items = Array.prototype.slice.call(w.querySelectorAll('.nav-menu a'));
                w.classList.toggle('active', items.some(function (a) { return a.classList.contains('active'); }));
                w.style.display = items.every(function (a) { return a.style.display === 'none'; }) ? 'none' : '';
            });
        }
        refresh();
        new MutationObserver(refresh).observe(nav, { subtree: true, attributes: true, attributeFilter: ['class', 'style'] });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
    else build();
})();
