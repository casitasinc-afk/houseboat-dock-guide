/* Houseboat Dock guide: guest id + "What we need from you" checklist.

   Stores ?r=<code> in localStorage (hs-guest-r) on every page, including the
   language chooser, and keeps it on same-origin language-switch links.

   CHECKLIST_ENDPOINT: base URL (no path). Leave empty until the App Airbnb
   Calendar bot provides one. When set, turning an item green POSTs JSON to
   <base>/checklist with Content-Type application/json:
     {"r": "<code>", "item": 1|2|3, "ts": "<ISO-8601>", "lang": "<lang>"}
   Optional "text" (≤500 chars, item 1 only) is omitted for now.
   POST only when the item turns green and r is present; otherwise stay local.
   A failed POST (non-200 or network) leaves the button green and queues the
   payload in localStorage, retried on the next page load. CORS is open for
   https://casitasinc-afk.github.io, so this is a normal CORS fetch. */
var CHECKLIST_ENDPOINT = '';

(function () {
  'use strict';
  var GUEST_KEY = 'hs-guest-r';
  var STATE_PREFIX = 'hs-checklist';
  var QUEUE_KEY = 'hs-checklist-queue';

  function storeGet(k) {
    try { return localStorage.getItem(k); } catch (e) { return null; }
  }
  function storeSet(k, v) {
    try { localStorage.setItem(k, v); } catch (e) {}
  }

  function guestId() {
    var r = '';
    try {
      r = (new URLSearchParams(location.search).get('r') || '').trim();
    } catch (e) {}
    if (r) storeSet(GUEST_KEY, r);
    return r || storeGet(GUEST_KEY) || '';
  }

  function stateKey(r) {
    return r ? STATE_PREFIX + ':' + r : STATE_PREFIX;
  }

  function loadState(r) {
    try {
      var raw = storeGet(stateKey(r));
      var o = raw ? JSON.parse(raw) : {};
      return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {};
    } catch (e) { return {}; }
  }

  function saveState(r, st) {
    storeSet(stateKey(r), JSON.stringify(st));
  }

  function apply(btn, done) {
    btn.setAttribute('aria-pressed', done ? 'true' : 'false');
    btn.classList.toggle('is-done', !!done);
  }

  function endpointUrl() {
    var base = (typeof CHECKLIST_ENDPOINT === 'string' ? CHECKLIST_ENDPOINT : '').trim();
    if (!base) return '';
    return base.replace(/\/+$/, '') + '/checklist';
  }

  function payload(r, item, lang) {
    return {
      r: r,
      item: item,
      ts: new Date().toISOString(),
      lang: lang || ''
    };
  }

  function queueGet() {
    try {
      var q = JSON.parse(storeGet(QUEUE_KEY) || '[]');
      return Array.isArray(q) ? q : [];
    } catch (e) { return []; }
  }
  function queueSet(q) { storeSet(QUEUE_KEY, JSON.stringify(q)); }

  function enqueue(body) {
    var q = queueGet();
    q.push(body);
    queueSet(q);
  }

  function dropQueued(r, item) {
    queueSet(queueGet().filter(function (p) {
      return !(p && p.r === r && p.item === item);
    }));
  }

  function postOne(body) {
    var url = endpointUrl();
    if (!url) return Promise.resolve(false);
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: true
    }).then(function (res) { return res.status === 200; });
  }

  function notifyDone(r, item, lang) {
    if (!endpointUrl() || !r) return;
    var body = payload(r, item, lang);
    postOne(body).then(function (ok) {
      if (!ok) enqueue(body);
    }).catch(function () { enqueue(body); });
  }

  function flushQueue() {
    if (!endpointUrl()) return;
    var q = queueGet();
    if (!q.length) return;
    var next = function () {
      if (!q.length) { queueSet(q); return; }
      postOne(q[0]).then(function (ok) {
        if (ok) {
          q.shift();
          queueSet(q);
          next();
        }
      }).catch(function () {});
    };
    next();
  }

  function withR(href, r) {
    if (!r || !href) return href;
    var u;
    try { u = new URL(href, location.href); } catch (e) { return href; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return href;
    if (u.origin !== location.origin) return href;
    if (u.searchParams.get('r') === r) return href;
    u.searchParams.set('r', r);
    if (/^[a-zA-Z][a-zA-Z+\-.]*:/.test(href)) return u.href;
    return u.pathname + u.search + u.hash;
  }

  function keepROnLinks(r) {
    if (!r) return;
    document.querySelectorAll('a[href]').forEach(function (a) {
      var next = withR(a.getAttribute('href'), r);
      if (next && next !== a.getAttribute('href')) a.setAttribute('href', next);
    });
    document.querySelectorAll('.lang select option, select.lang option').forEach(function (opt) {
      if (!opt.value) return;
      var next = withR(opt.value, r);
      if (next) opt.value = next;
    });
  }

  function watchLinks(r) {
    if (!r) return;
    document.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('a[href]');
      if (!a) return;
      var next = withR(a.getAttribute('href'), r);
      if (next && next !== a.getAttribute('href')) a.setAttribute('href', next);
    }, true);
  }

  function initChecklist(r) {
    var root = document.querySelector('.hs-checklist');
    if (!root) return;
    var lang = root.getAttribute('data-lang') || document.documentElement.lang || '';
    var st = loadState(r);
    root.querySelectorAll('.hs-check').forEach(function (btn) {
      var item = btn.getAttribute('data-item');
      apply(btn, !!st[item]);
      btn.addEventListener('click', function () {
        var done = btn.getAttribute('aria-pressed') !== 'true';
        apply(btn, done);
        st[item] = done;
        saveState(r, st);
        var n = parseInt(item, 10);
        if (isNaN(n)) n = item;
        if (done) {
          var url = btn.getAttribute('data-open');
          if (url) {
            var w = window.open(url, '_blank', 'noopener,noreferrer');
            if (w) w.opener = null;
          }
          notifyDone(r, n, lang);
        } else if (r) {
          dropQueued(r, n);
        }
      });
    });
  }

  function init() {
    var r = guestId();
    if (r) {
      try { document.documentElement.setAttribute('data-hs-r', r); } catch (e) {}
    }
    keepROnLinks(r);
    watchLinks(r);
    flushQueue();
    initChecklist(r);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
