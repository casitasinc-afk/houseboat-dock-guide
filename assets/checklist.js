/* Houseboat Dock guide: "What we need from you" checklist buttons.
   Toggles red/green with a check mark, remembers state in localStorage,
   reads a guest id from ?r=<code>, and optionally POSTs each toggle.

   CHECKLIST_ENDPOINT: leave empty until the App Airbnb Calendar bot provides a URL.
   When set, each toggle POSTs JSON {r, item, done, lang, ts} with fetch
   (keepalive; falls back to mode: 'no-cors' if the CORS request fails). */
var CHECKLIST_ENDPOINT = '';

(function () {
  'use strict';
  var GUEST_KEY = 'hs-guest-r';
  var STATE_PREFIX = 'hs-checklist';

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

  function notify(r, item, done, lang) {
    if (!CHECKLIST_ENDPOINT) return;
    var payload = JSON.stringify({
      r: r || '',
      item: item,
      done: !!done,
      lang: lang || '',
      ts: Date.now()
    });
    var fallback = function () {
      try {
        fetch(CHECKLIST_ENDPOINT, {
          method: 'POST',
          body: payload,
          keepalive: true,
          mode: 'no-cors'
        }).catch(function () {});
      } catch (e) {}
    };
    try {
      fetch(CHECKLIST_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        keepalive: true
      }).catch(fallback);
    } catch (e) {
      fallback();
    }
  }

  function init() {
    var root = document.querySelector('.hs-checklist');
    if (!root) return;
    var r = guestId();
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
        if (done) {
          var url = btn.getAttribute('data-open');
          if (url) {
            var w = window.open(url, '_blank', 'noopener,noreferrer');
            if (w) w.opener = null;
          }
        }
        var n = parseInt(item, 10);
        notify(r, isNaN(n) ? item : n, done, lang);
      });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
