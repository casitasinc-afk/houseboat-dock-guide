/* Houseboat Dock guide: guest id + "What we need from you" checklist.

   Stores ?r=<code> in localStorage (hs-guest-r) on every page, including the
   language chooser, and keeps it on same-origin language-switch links.

   CHECKLIST_ENDPOINT: base URL (no path). POSTs JSON to <base>/checklist
   with Content-Type application/json (no Authorization header):
     {"r": "<code>", "item": 1|2|3, "ts": "<ISO-8601>", "lang": "<lang>"}
   Optional "text" (≤500 chars, item 1 only) is omitted until there is an input.
   POST only when the item turns green and r is present; otherwise stay local.
   The API accepts Origin https://casitasinc-afk.github.io only (others 403).
   200 = ok. Do not queue or retry 400/403/413 (drop them). For 429, 5xx, or
   a network error, keep the button green, queue the payload, and retry once
   on the next page load (at most one flush per load, no retry loops, deduped
   per r+item). */
var CHECKLIST_ENDPOINT = 'https://checklist-api-production-e4b118f5.up.railway.app';

(function () {
  'use strict';
  var GUEST_KEY = 'hs-guest-r';
  var STATE_PREFIX = 'hs-checklist';
  var QUEUE_KEY = 'hs-checklist-queue';
  var DROP = { 400: 1, 403: 1, 413: 1 };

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

  function itemKey(p) {
    return String((p && p.r) || '') + ':' + String((p && p.item) || '');
  }

  function dedupeQueue(q) {
    var seen = {}, out = [];
    (q || []).forEach(function (p) {
      if (!p || p.item == null) return;
      var k = itemKey(p);
      if (seen[k] != null) out[seen[k]] = p;
      else { seen[k] = out.length; out.push(p); }
    });
    return out;
  }

  function enqueue(body) {
    var q = dedupeQueue(queueGet()).filter(function (p) { return itemKey(p) !== itemKey(body); });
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
    if (!url) return Promise.resolve({ status: 0, ok: false });
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: true
    }).then(function (res) {
      return { status: res.status, ok: res.status === 200 };
    });
  }

  function notifyDone(r, item, lang) {
    if (!endpointUrl() || !r) return;
    var body = payload(r, item, lang);
    postOne(body).then(function (res) {
      if (res.ok || DROP[res.status]) return;
      enqueue(body);
    }).catch(function () { enqueue(body); });
  }

  // One flush per page load: try each unique queued item at most once.
  // Drop 200/400/403/413; on 429, 5xx, or network error stop and leave the rest queued.
  function flushQueue() {
    if (!endpointUrl()) return;
    var q = dedupeQueue(queueGet());
    queueSet(q);
    if (!q.length) return;
    var next = function () {
      if (!q.length) { queueSet(q); return; }
      postOne(q[0]).then(function (res) {
        if (res.ok || DROP[res.status]) {
          q.shift();
          queueSet(q);
          next();
        } else {
          queueSet(q);
        }
      }).catch(function () { queueSet(q); });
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
