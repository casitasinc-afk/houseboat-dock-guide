/* Houseboat Dock guide: guest id + "What we need from you" checklist.

   Stores ?r=<code> in localStorage (hs-guest-r) on every page, including the
   language chooser and the checklist-embed iframe. Also tries document.referrer
   (Google Sites sometimes forwards the parent URL, with ?r=, as the referrer)
   when the embed URL itself has no ?r=. If no code is known, the arrival form
   shows an optional "Booking code (HM…)" field; a value is stored as hs-guest-r.

   CHECKLIST_ENDPOINT: base URL (no path). POSTs JSON to <base>/checklist
   with Content-Type application/json (no Authorization header):
     {"r": "<code>", "item": 1|2|3, "ts": "<ISO-8601>", "lang": "<lang>"}
   Item 1 also sends "text" (≤500 chars), a compact machine-friendly string
   such as "transport=car; plate=1AB2345; eta=16:30".
   POST only when an item is completed and r is present; otherwise stay local.
   The API accepts Origin https://casitasinc-afk.github.io only (others 403).
   200 = ok. Do not queue or retry 400/403/413 (drop them). For 429, 5xx, or
   a network error, keep the button green, queue the payload, and retry once
   on the next page load (at most one flush per load, no retry loops, deduped
   per r+item).

   Button 1 opens an inline arrival form instead of turning green immediately.
   Send validates, stores answers, shows a short summary, and POSTs. Tapping
   a green button 1 reopens the form to edit and re-send. Airbnb messages are
   offered as a secondary link and are not opened automatically. */
var CHECKLIST_ENDPOINT = 'https://checklist-api-production-e4b118f5.up.railway.app';

(function () {
  'use strict';
  var GUEST_KEY = 'hs-guest-r';
  var STATE_PREFIX = 'hs-checklist';
  var ARRIVAL_PREFIX = 'hs-arrival';
  var QUEUE_KEY = 'hs-checklist-queue';
  var DROP = { 400: 1, 403: 1, 413: 1 };

  function storeGet(k) {
    try { return localStorage.getItem(k); } catch (e) { return null; }
  }
  function storeSet(k, v) {
    try { localStorage.setItem(k, v); } catch (e) {}
  }

  var currentR = '';

  function queryR(search) {
    try {
      return (new URLSearchParams(search || '').get('r') || '').trim();
    } catch (e) { return ''; }
  }

  function rFromReferrer() {
    var ref = '';
    try { ref = document.referrer || ''; } catch (e) { return ''; }
    if (!ref) return '';
    try {
      var u = new URL(ref);
      var r = (u.searchParams.get('r') || '').trim();
      if (r) return r;
      if (u.hash && u.hash.indexOf('r=') !== -1) {
        var h = u.hash.replace(/^#/, '');
        if (h.charAt(0) === '?') h = h.slice(1);
        r = (new URLSearchParams(h).get('r') || '').trim();
        if (r) return r;
      }
    } catch (e) {}
    try {
      var m = /[?&#]r=([^&?#]+)/.exec(ref);
      return m ? decodeURIComponent(m[1].replace(/\+/g, ' ')).trim() : '';
    } catch (e2) { return ''; }
  }

  function normBooking(v) {
    return String(v || '').trim().toUpperCase().replace(/\s+/g, '');
  }

  function adoptGuestId(r) {
    r = normBooking(r);
    if (!r) return currentR;
    var prev = currentR;
    if (prev === r) return r;
    storeSet(GUEST_KEY, r);
    if (!prev) {
      var keyed = loadState(r);
      var unkeyed = loadState('');
      var k;
      var empty = true;
      for (k in keyed) { if (Object.prototype.hasOwnProperty.call(keyed, k)) { empty = false; break; } }
      if (empty) {
        for (k in unkeyed) { if (Object.prototype.hasOwnProperty.call(unkeyed, k)) { empty = false; break; } }
        if (!empty) saveState(r, unkeyed);
      }
      var ka = loadArrival(r);
      var ua = loadArrival('');
      if (!ka.transport && ua.transport) saveArrival(r, ua);
    }
    currentR = r;
    try { document.documentElement.setAttribute('data-hs-r', r); } catch (e) {}
    return r;
  }

  function guestId() {
    var r = '';
    try { r = queryR(location.search); } catch (e) {}
    if (!r) r = rFromReferrer();
    if (!r) r = storeGet(GUEST_KEY) || '';
    r = String(r || '').trim();
    if (r) adoptGuestId(r);
    return currentR || r;
  }

  function stateKey(r) {
    return r ? STATE_PREFIX + ':' + r : STATE_PREFIX;
  }
  function arrivalKey(r) {
    return r ? ARRIVAL_PREFIX + ':' + r : ARRIVAL_PREFIX;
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

  function loadArrival(r) {
    try {
      var raw = storeGet(arrivalKey(r));
      var o = raw ? JSON.parse(raw) : {};
      if (!o || typeof o !== 'object' || Array.isArray(o)) return {};
      delete o.date; // reservation already has the date
      return o;
    } catch (e) { return {}; }
  }
  function saveArrival(r, a) {
    storeSet(arrivalKey(r), JSON.stringify({
      transport: a.transport || '',
      plate: a.plate || '',
      eta: a.eta || ''
    }));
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

  function payload(r, item, lang, text) {
    var body = {
      r: r,
      item: item,
      ts: new Date().toISOString(),
      lang: lang || ''
    };
    if (item === 1 && text) body.text = String(text).slice(0, 500);
    return body;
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

  function notifyDone(r, item, lang, text) {
    if (!endpointUrl() || !r) return;
    var body = payload(r, item, lang, text);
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

  function normTime(v) {
    if (!v) return '';
    var p = String(v).split(':');
    if (p.length < 2) return String(v);
    return ('0' + p[0]).slice(-2) + ':' + ('0' + p[1]).slice(-2);
  }
  function displayPlate(v) {
    return String(v || '').toUpperCase().replace(/\s+/g, ' ').trim();
  }
  function machinePlate(v) {
    return displayPlate(v).replace(/\s+/g, '');
  }
  function arrivalText(a) {
    var parts = ['transport=' + a.transport];
    if (a.transport === 'car' && a.plate) parts.push('plate=' + machinePlate(a.plate));
    if (a.eta) parts.push('eta=' + normTime(a.eta));
    return parts.join('; ').slice(0, 500);
  }
  function chipLabel(form, transport) {
    var c = form.querySelector('.hs-chip[data-transport="' + transport + '"]');
    return c ? c.textContent.replace(/\s+/g, ' ').trim() : transport;
  }
  function summary(a, form) {
    var parts = [chipLabel(form, a.transport)];
    if (a.transport === 'car' && a.plate) parts.push(displayPlate(a.plate));
    if (a.eta) parts.push(normTime(a.eta));
    return parts.join(' · ');
  }

  function setTransport(form, transport) {
    form.querySelectorAll('.hs-chip').forEach(function (c) {
      c.setAttribute('aria-pressed', c.getAttribute('data-transport') === transport ? 'true' : 'false');
    });
    var plateWrap = form.querySelector('.hs-arrival-plate');
    if (plateWrap) plateWrap.hidden = transport !== 'car';
  }

  function showBookingField(form, r) {
    var wrap = form.querySelector('.hs-arrival-booking');
    if (wrap) wrap.hidden = !!r;
  }

  function fillForm(form, a) {
    a = a || {};
    setTransport(form, a.transport || '');
    var plate = form.querySelector('[name="plate"]');
    var eta = form.querySelector('[name="eta"]');
    if (plate) plate.value = displayPlate(a.plate || '');
    if (eta) eta.value = normTime(a.eta || '');
    var err = form.querySelector('.hs-arrival-err');
    if (err) { err.hidden = true; err.textContent = ''; }
    showBookingField(form, currentR);
  }

  function readForm(form) {
    var chip = form.querySelector('.hs-chip[aria-pressed="true"]');
    var plate = form.querySelector('[name="plate"]');
    var eta = form.querySelector('[name="eta"]');
    return {
      transport: chip ? chip.getAttribute('data-transport') : '',
      plate: plate ? displayPlate(plate.value) : '',
      eta: eta ? normTime(eta.value) : ''
    };
  }

  function validate(a, form) {
    if (!a.transport || !a.eta) return form.getAttribute('data-msg-details') || '';
    if (a.transport === 'car' && !machinePlate(a.plate)) return form.getAttribute('data-msg-plate') || '';
    return '';
  }

  function setFormOpen(form, btn, open) {
    form.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.classList.toggle('is-open', !!open);
  }

  function initArrival(root, r, lang, st) {
    var btn = root.querySelector('.hs-check[data-item="1"]');
    var form = root.querySelector('.hs-arrival');
    if (!btn || !form) return;
    var label = btn.querySelector('.hs-check-label');
    if (label && !label.getAttribute('data-default-label')) {
      label.setAttribute('data-default-label', label.textContent.replace(/\s+/g, ' ').trim());
    }

    var saved = loadArrival(currentR || r);
    if (st['1'] && saved.transport && saved.eta) {
      apply(btn, true);
      if (label) label.textContent = summary(saved, form);
    }
    fillForm(form, saved);
    showBookingField(form, currentR);

    var bookingInput = form.querySelector('[name="booking"]');
    if (bookingInput) {
      bookingInput.addEventListener('input', function () {
        var s = this.selectionStart, e = this.selectionEnd, v = this.value.toUpperCase();
        this.value = v;
        try { this.setSelectionRange(s, e); } catch (err) {}
      });
      bookingInput.addEventListener('change', function () {
        var code = normBooking(this.value);
        if (code) {
          adoptGuestId(code);
          showBookingField(form, currentR);
        }
      });
    }

    form.querySelectorAll('.hs-chip').forEach(function (chip) {
      chip.addEventListener('click', function () {
        setTransport(form, chip.getAttribute('data-transport'));
        var err = form.querySelector('.hs-arrival-err');
        if (err) { err.hidden = true; err.textContent = ''; }
        if (chip.getAttribute('data-transport') === 'car') {
          var plate = form.querySelector('[name="plate"]');
          if (plate) plate.focus();
        }
      });
    });

    var plateInput = form.querySelector('[name="plate"]');
    if (plateInput) {
      plateInput.addEventListener('input', function () {
        var s = this.selectionStart, e = this.selectionEnd, v = this.value.toUpperCase();
        this.value = v;
        try { this.setSelectionRange(s, e); } catch (err) {}
      });
    }

    btn.addEventListener('click', function () {
      var open = form.hidden;
      setFormOpen(form, btn, open);
      if (open) fillForm(form, loadArrival(currentR));
    });

    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var a = readForm(form);
      var err = form.querySelector('.hs-arrival-err');
      var msg = validate(a, form);
      if (msg) {
        if (err) { err.hidden = false; err.textContent = msg; }
        return;
      }
      if (err) { err.hidden = true; err.textContent = ''; }
      if (bookingInput) {
        var code = normBooking(bookingInput.value);
        if (code) adoptGuestId(code);
      }
      var id = currentR;
      saveArrival(id, a);
      st['1'] = true;
      saveState(id, st);
      apply(btn, true);
      if (label) label.textContent = summary(a, form);
      setFormOpen(form, btn, false);
      showBookingField(form, currentR);
      notifyDone(id, 1, lang, arrivalText(a));
    });
  }

  function initChecklist(r) {
    var scope = document.getElementById('hs-checklist-mount') || document;
    var root = scope.querySelector('.hs-checklist');
    if (!root) return;
    var lang = root.getAttribute('data-lang') || document.documentElement.lang || '';
    if (r && !currentR) adoptGuestId(r);
    var st = loadState(currentR);
    initArrival(root, currentR, lang, st);
    root.querySelectorAll('.hs-check').forEach(function (btn) {
      var item = btn.getAttribute('data-item');
      if (item === '1') return;
      apply(btn, !!st[item]);
      btn.addEventListener('click', function () {
        var done = btn.getAttribute('aria-pressed') !== 'true';
        apply(btn, done);
        st[item] = done;
        saveState(currentR, st);
        var n = parseInt(item, 10);
        if (isNaN(n)) n = item;
        if (done) notifyDone(currentR, n, lang);
        else if (currentR) dropQueued(currentR, n);
      });
    });
  }

  var LANG_ALIASES = {
    'zh-tw': 'zh-TW', 'zh-hk': 'zh-TW', 'zh-mo': 'zh-TW',
    'zh-cn': 'zh-CN', 'zh-sg': 'zh-CN', 'zh': 'zh-CN',
    'nb': 'no', 'nn': 'no', 'nb-no': 'no', 'nn-no': 'no',
    'in': 'id', 'iw': 'he'
  };

  function supportedLangs() {
    var out = [];
    document.querySelectorAll('template[data-hs-lang]').forEach(function (t) {
      out.push(t.getAttribute('data-hs-lang'));
    });
    return out;
  }

  function resolveLang(tag, supported) {
    var l = String(tag || '').toLowerCase().replace(/_/g, '-');
    if (!l) return '';
    var hit = LANG_ALIASES[l];
    if (hit && supported.indexOf(hit) !== -1) return hit;
    for (var i = 0; i < supported.length; i++) {
      if (supported[i].toLowerCase() === l) return supported[i];
    }
    var pre = l.split('-')[0];
    hit = LANG_ALIASES[pre];
    if (hit && supported.indexOf(hit) !== -1) return hit;
    for (var i = 0; i < supported.length; i++) {
      if (supported[i].toLowerCase() === pre) return supported[i];
    }
    return '';
  }

  function pickBrowserLang(supported) {
    var list = [];
    try {
      if (navigator.languages && navigator.languages.length) {
        list = Array.prototype.slice.call(navigator.languages);
      } else if (navigator.language) {
        list = [navigator.language];
      }
    } catch (e) {}
    for (var i = 0; i < list.length; i++) {
      var c = resolveLang(list[i], supported);
      if (c) return c;
    }
    return supported.indexOf('en') !== -1 ? 'en' : (supported[0] || 'en');
  }

  function mountChecklistLang(lang) {
    var mount = document.getElementById('hs-checklist-mount');
    if (!mount) return false;
    var tpl = document.querySelector('template[data-hs-lang="' + lang + '"]');
    if (!tpl) {
      tpl = document.querySelector('template[data-hs-lang="en"]');
      lang = tpl ? 'en' : lang;
    }
    if (!tpl) return false;
    mount.innerHTML = '';
    mount.appendChild(tpl.content.cloneNode(true));
    mount.setAttribute('data-active-lang', lang);
    try { document.documentElement.lang = lang; } catch (e) {}
    var sel = document.getElementById('hs-need-lang');
    if (sel && sel.value !== lang) sel.value = lang;
    document.querySelectorAll('a.lc[data-lang]').forEach(function (a) {
      a.classList.toggle('sug', a.getAttribute('data-lang') === lang);
    });
    return true;
  }

  function bindRootLangSwitch(r) {
    var mount = document.getElementById('hs-checklist-mount');
    if (!mount) return;

    if (!mount.querySelector('.hs-checklist') || !mount.getAttribute('data-active-lang')) {
      if (document.body && document.body.classList.contains('hs-embed')) {
        var q = '';
        try { q = (new URLSearchParams(location.search).get('lang') || '').trim(); } catch (e) {}
        mountChecklistLang(resolveLang(q, supportedLangs()) || 'en');
      } else {
        mountChecklistLang(pickBrowserLang(supportedLangs()));
      }
    }

    function show(lang) {
      if (!lang) return;
      if (mount.getAttribute('data-active-lang') === lang && mount.querySelector('.hs-checklist')) return;
      if (!mountChecklistLang(lang)) return;
      keepROnLinks(r);
      initChecklist(r);
    }

    var sel = document.getElementById('hs-need-lang');
    if (sel) {
      sel.addEventListener('change', function () { show(sel.value); });
    }
    document.querySelectorAll('a.lc[data-lang]').forEach(function (a) {
      a.addEventListener('pointerdown', function () { show(a.getAttribute('data-lang')); });
    });
  }

  function init() {
    var r = guestId();
    if (r) {
      try { document.documentElement.setAttribute('data-hs-r', r); } catch (e) {}
    }
    keepROnLinks(r);
    watchLinks(r);
    bindRootLangSwitch(r);
    flushQueue();
    initChecklist(currentR);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
