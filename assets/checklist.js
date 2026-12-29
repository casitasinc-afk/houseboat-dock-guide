/* Houseboat Dock guide: guest id + "What we need from you" checklist.

   Stores ?r=<code> in localStorage (hs-guest-r) on every page, including the
   language chooser and the checklist-embed iframe. Also tries document.referrer
   (Google Sites sometimes forwards the parent URL, with ?r=, as the referrer)
   when the embed URL itself has no ?r=. If no full r is known, the arrival form
   shows an optional "last 4 characters of your booking code" field; a complete
   4-character A-Z0-9 value is stored as hs-guest-r4. "Where is my code?" opens
   https://www.airbnb.com/trips in a new tab.

   CHECKLIST_ENDPOINT: base URL (no path). POSTs JSON to <base>/checklist
   with Content-Type application/json (no Authorization header):
     {"r": "<code>", "item": 1|2|3|4, "ts": "<ISO-8601>", "lang": "<lang>"}
   Item 1 also sends "text" (≤500 chars), a compact machine-friendly string
   such as "transport=car; plate=1AB2345; eta=16:30".
   POST when an item is completed and a guest id is known. A full r sends
   {r, item, ts, lang, text?}. If only r4 is known (exactly 4 chars A-Z0-9),
   send {"r4":"XXXX", item, ts, lang, text?} with no r. If both are known,
   send r only. Invalid r4 responses (400) are dropped, not retried.
   The r4 field is optional; the form still works locally without it.
   The API accepts Origin https://casitasinc-afk.github.io only (others 403).
   200 = ok. Do not queue or retry 400/403/413 (drop them). For 429, 5xx, or
   a network error, keep the button green, queue the payload, and retry once
   on the next page load (at most one flush per load, no retry loops, deduped
   per r+item).

   t455u / t456u code check: while the guest types a code in the arrival form (last 4, or the full HM code), the guide
   POSTs it to <base>/validate ({"r":"HM..."} or {"r4":"AB12"}, plus "did": a random id in localStorage, hs-guest-did).
   The API answers {"status":"ok|unknown|ambiguous|unavailable|limited"} and knows only salted hashes (no codes are
   published here). A check is sent only when the value looks complete (4 chars or HM+8), and last-4 input is debounced
   so typing a full code does not also spend a try on the first 4 characters. ok -> green check (and does not count as a
   try). unknown / ambiguous -> a friendly message in the page language (data-msg-code-* on the form). limited (5 unique
   misses, then a 15-minute cooldown) -> data-msg-code-limited. unavailable / network error -> nothing is shown. The same
   string is not re-checked. A bad code never blocks sending: the first tap of Send only warns, the second tap sends as
   before, including when the API has returned limited. A full ?r= that the API does not know also shows the warning and
   the code field.

   Each item has an empty tick box. Items 2 and 3 toggle when the row is
   tapped. Item 1: the tick box is ticked by hand (or after a successful
   Send); tapping the label opens the arrival form. Send still validates,
   stores answers, shows a short summary, POSTs, and ticks the box. Tapping
   a completed item 1 label reopens the form to edit and re-send. Airbnb
   messages are a secondary link and are not opened automatically.
   The rest of the page under the three boxes stays hidden until all three
   are ticked (state is already stored in localStorage). */
var CHECKLIST_ENDPOINT = 'https://pamzwqmjeizcieciaijf.supabase.co/functions/v1/checklist-api';
var CHECKLIST_R4_ENABLED = true;

(function () {
  'use strict';
  var GUEST_KEY = 'hs-guest-r';
  var R4_KEY = 'hs-guest-r4';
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
  var currentR4 = '';
  var rBad = false; // the stored / ?r= full code is not a current houseboat stay (API said unknown)
  var r4Bad = false; // the stored last-4 code was rejected (unknown / ambiguous) by the API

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

  function normR4(v) {
    return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  }

  function isValidR4(v) {
    return /^[A-Z0-9]{4}$/.test(String(v || ''));
  }

  function adoptR4(code) {
    code = normR4(code);
    if (!isValidR4(code)) return currentR4;
    storeSet(R4_KEY, code);
    currentR4 = code;
    return code;
  }

  function clearR4() {
    currentR4 = '';
    try { localStorage.removeItem(R4_KEY); } catch (e) {}
  }

  function loadStoredR4() {
    var v = normR4(storeGet(R4_KEY) || '');
    currentR4 = isValidR4(v) ? v : '';
    return currentR4;
  }

  function adoptGuestId(r) {
    r = normBooking(r);
    if (!r) return currentR;
    if (isValidR4(r) && r.length === 4) {
      adoptR4(r);
      return currentR;
    }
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
    // A leftover 4-character value in hs-guest-r is the last-4 code, not a full r.
    if (r && isValidR4(normR4(r)) && normR4(r).length === 4 && normBooking(r).length === 4) {
      adoptR4(r);
      try { localStorage.removeItem(GUEST_KEY); } catch (e) {}
      r = '';
    }
    if (r) adoptGuestId(r);
    if (!currentR) loadStoredR4();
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
    var o = {
      transport: a.transport || '',
      plate: a.plate || '',
      eta: a.eta || ''
    };
    if (a.transport === 'car' && a.plates && a.plates.length > 1) o.plates = a.plates.slice(0, MAX_CARS);
    if (a.guests) o.guests = a.guests;
    storeSet(arrivalKey(r), JSON.stringify(o));
  }

  // ---- t97u: guests stepper, several cars ----
  var MAX_CARS = 5;
  var MIN_GUESTS = 1;
  var MAX_GUESTS = 16;
  var guestsTouched = false; // the guest used − / + (then a reservation default never overrides it)
  var guestsDefault = 0; // reservation guest count from the API (0 = unknown)
  var guestsFor = ''; // code the default was fetched for

  function clampGuests(n) {
    n = parseInt(n, 10);
    if (isNaN(n)) return 0;
    return Math.max(MIN_GUESTS, Math.min(MAX_GUESTS, n));
  }

  function guestsValue(form) {
    var out = form.querySelector('.hs-guests-n');
    return out ? (clampGuests(out.textContent) || MIN_GUESTS) : 0;
  }

  function setGuests(form, n) {
    var out = form.querySelector('.hs-guests-n');
    if (!out) return;
    n = clampGuests(n) || MIN_GUESTS;
    out.textContent = String(n);
    var minus = form.querySelector('.hs-step-minus');
    var plus = form.querySelector('.hs-step-plus');
    if (minus) minus.disabled = n <= MIN_GUESTS;
    if (plus) plus.disabled = n >= MAX_GUESTS;
  }

  function guestsUrl() {
    var base = CHECKLIST_ENDPOINT || '';
    return base ? base.replace(/\/+$/, '') + '/guests' : '';
  }

  var stayCache = {};
  var staySeq = 0;
  function formatStayDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    if (!m) return String(iso || '');
    return m[3] + '.' + m[2] + '.' + m[1];
  }
  function renderStayCard(form, info) {
    var card = form.querySelector('.hs-stay-card');
    if (!card) return;
    if (!info || !info.houseboat) {
      card.hidden = true;
      return;
    }
    var boatEl = card.querySelector('.hs-stay-boat');
    var codeRow = card.querySelector('.hs-stay-code-row');
    var codeEl = card.querySelector('.hs-stay-code');
    var lockEl = card.querySelector('.hs-stay-locked');
    if (boatEl) boatEl.textContent = info.houseboat;
    if (info.entry_code) {
      if (codeEl) codeEl.textContent = info.entry_code;
      if (codeRow) codeRow.hidden = false;
      if (lockEl) lockEl.hidden = true;
    } else if (info.code_locked) {
      if (codeRow) codeRow.hidden = true;
      if (lockEl) {
        var tpl = lockEl.getAttribute('data-tpl') || '';
        var d = formatStayDate(info.checkin_date);
        lockEl.textContent = d ? tpl.replace('{date}', d) : tpl.replace(/\s*[（(]\{date\}[）)]/, '');
        lockEl.hidden = !lockEl.textContent;
      }
    } else {
      if (codeRow) codeRow.hidden = true;
      if (lockEl) lockEl.hidden = true;
    }
    card.hidden = false;
  }
  function fetchStayInfo(kind, value) {
    var url = guestsUrl();
    if (!url || !value) return Promise.resolve(null);
    var key = kind + ':' + value;
    if (stayCache[key]) return stayCache[key];
    var body = kind === 'r' ? { r: value } : { r4: value };
    var pr = fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store'
    }).then(function (res) {
      if (!res.ok) return null;
      return res.json().then(function (j) {
        if (!j || j.status !== 'ok') return null;
        return {
          guests: clampGuests(j.guests) || 0,
          houseboat: j.houseboat ? String(j.houseboat) : '',
          entry_code: j.entry_code ? String(j.entry_code) : '',
          code_locked: !!j.code_locked,
          checkin_date: j.checkin_date ? String(j.checkin_date) : ''
        };
      });
    }).catch(function () { return null; });
    stayCache[key] = pr;
    // Do not cache failures or locked responses (so refreshing at 12:00 immediately unlocks).
    pr.then(function (info) { if (!info || info.code_locked) delete stayCache[key]; });
    return pr;
  }

  // Default = the reservation's guest count + houseboat name & door code (gated at 12:00 Prague time on arrival day).
  function refreshGuestsDefault(form, kind, value, expectedVal) {
    if (!kind || !value) { renderStayCard(form, null); return; }
    var key = kind + ':' + value;
    var my = ++staySeq;
    fetchStayInfo(kind, value).then(function (info) {
      if (my !== staySeq) return;
      if (expectedVal) {
        var inp = form.querySelector('[name="r4"], [name="booking"], #hs-booking');
        if (inp && parseCodeInput(inp.value).v !== expectedVal) return;
      }
      renderStayCard(form, info);
      if (!expectedVal) { try { renderBoatCard(info); } catch (e) {} }
      if (!info || !info.guests || !form.querySelector('.hs-guests-n')) return;
      guestsDefault = info.guests;
      guestsFor = key;
      if (guestsTouched) return;
      var saved = loadArrival(currentR);
      if (saved && saved.guests) return;
      setGuests(form, info.guests);
    });
  }

  function plateInputs(form) {
    return Array.prototype.slice.call(form.querySelectorAll('.hs-plates input'));
  }

  function renumberCars(form) {
    var rows = form.querySelectorAll('.hs-plates .hs-plate-row');
    var box = form.querySelector('.hs-plates');
    var tpl = box ? (box.getAttribute('data-car-n') || 'Car {n}') : 'Car {n}';
    Array.prototype.forEach.call(rows, function (row, i) {
      row.setAttribute('data-car', String(i + 1));
      var lab = row.querySelector('label');
      var inp = row.querySelector('input');
      if (inp) {
        inp.id = i === 0 ? 'hs-plate' : 'hs-plate-' + (i + 1);
        if (lab) lab.setAttribute('for', inp.id);
      }
      var tag = row.querySelector('.hs-car-n');
      if (i === 0) {
        if (tag) tag.remove();
      } else {
        if (!tag && lab) {
          tag = document.createElement('span');
          tag.className = 'hs-car-n';
          lab.insertBefore(tag, lab.firstChild);
        }
        if (tag) tag.textContent = tpl.replace('{n}', String(i + 1)) + ' · ';
      }
    });
    var add = form.querySelector('.hs-add-car');
    if (add) add.hidden = rows.length >= MAX_CARS;
  }

  function addCarRow(form, value) {
    var box = form.querySelector('.hs-plates');
    if (!box) return null;
    var rows = box.querySelectorAll('.hs-plate-row');
    if (rows.length >= MAX_CARS) return null;
    var first = rows[0];
    var row = first.cloneNode(true);
    var hint = row.querySelector('.hs-plate-hint');
    if (hint) hint.remove();
    var inp = row.querySelector('input');
    inp.value = value ? displayPlate(value) : '';
    inp.removeAttribute('name');
    var line = row.querySelector('.hs-plate-line');
    var rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'hs-remove-car';
    rm.setAttribute('aria-label', box.getAttribute('data-remove') || 'Remove this car');
    rm.textContent = '×';
    line.appendChild(rm);
    box.appendChild(row);
    bindPlateUpper(inp);
    rm.addEventListener('click', function () {
      row.remove();
      renumberCars(form);
      var add = form.querySelector('.hs-add-car');
      if (add && !add.hidden) add.focus();
    });
    renumberCars(form);
    return inp;
  }

  function setPlates(form, plates) {
    var box = form.querySelector('.hs-plates');
    if (!box) return;
    Array.prototype.slice.call(box.querySelectorAll('.hs-plate-row')).slice(1).forEach(function (r) { r.remove(); });
    plates = plates || [];
    var first = form.querySelector('#hs-plate');
    if (first) first.value = displayPlate(plates[0] || '');
    for (var i = 1; i < Math.min(plates.length, MAX_CARS); i++) addCarRow(form, plates[i]);
    renumberCars(form);
  }

  function bindPlateUpper(inp) {
    if (!inp || inp.getAttribute('data-upper')) return;
    inp.setAttribute('data-upper', '1');
    inp.addEventListener('input', function () {
      var s = this.selectionStart, e = this.selectionEnd, v = this.value.toUpperCase();
      this.value = v;
      try { this.setSelectionRange(s, e); } catch (err) {}
    });
  }

  function readPlates(form) {
    var out = [];
    plateInputs(form).forEach(function (inp) {
      var v = displayPlate(inp.value);
      if (machinePlate(v) && out.indexOf(v) === -1) out.push(v);
    });
    return out;
  }

  function apply(btn, done) {
    if (!btn) return;
    btn.setAttribute('aria-pressed', done ? 'true' : 'false');
    btn.classList.toggle('is-done', !!done);
    var tick = btn.querySelector('.hs-tick') || (btn.closest('.hs-check-item') && btn.closest('.hs-check-item').querySelector('.hs-tick'));
    if (tick) tick.checked = !!done;
  }

  function allTicked(root) {
    if (!root) return false;
    for (var i = 1; i <= 4; i++) {
      var tick = root.querySelector('.hs-tick[data-item="' + i + '"]');
      var btn = root.querySelector('.hs-check[data-item="' + i + '"]');
      var on = tick ? tick.checked : (btn && btn.getAttribute('aria-pressed') === 'true');
      if (!on) return false;
    }
    return true;
  }

  function syncUnlock(root, instant) {
    if (!root) return;
    var unlocked = allTicked(root);
    var block = root.closest('.hs-need-block');
    var hint = block ? block.querySelector('.hs-unlock-hint') : root.parentNode && root.parentNode.querySelector('.hs-unlock-hint');
    if (hint) hint.hidden = unlocked;
    if (block) block.classList.toggle('is-unlocked', unlocked);
    var rests = [];
    if (block) {
      block.querySelectorAll('.hs-rest').forEach(function (el) { rests.push(el); });
      var n = block.nextElementSibling;
      while (n) {
        if (n.classList && n.classList.contains('hs-rest')) rests.push(n);
        n = n.nextElementSibling;
      }
    } else {
      (root.parentNode || document).querySelectorAll('.hs-rest').forEach(function (el) { rests.push(el); });
    }
    rests.forEach(function (el) {
      if (unlocked) {
        el.removeAttribute('hidden');
        el.removeAttribute('inert');
        el.setAttribute('aria-hidden', 'false');
        if (instant) {
          el.classList.add('is-open', 'is-instant');
        } else {
          void el.offsetWidth;
          el.classList.add('is-open');
          el.classList.remove('is-instant');
        }
      } else {
        el.classList.remove('is-open', 'is-instant');
        el.setAttribute('hidden', '');
        el.setAttribute('aria-hidden', 'true');
        el.setAttribute('inert', '');
      }
    });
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

  function payloadR4(r4, item, lang, text) {
    var body = {
      r4: r4,
      item: item,
      ts: new Date().toISOString(),
      lang: lang || ''
    };
    if (item === 1 && text) body.text = String(text).slice(0, 500);
    return body;
  }

  function isR4Only(p) {
    return !!(p && p.r4 && !p.r);
  }

  function queueGet() {
    try {
      var q = JSON.parse(storeGet(QUEUE_KEY) || '[]');
      return Array.isArray(q) ? q : [];
    } catch (e) { return []; }
  }
  function queueSet(q) { storeSet(QUEUE_KEY, JSON.stringify(q)); }

  function itemKey(p) {
    if (p && p.r) return 'r:' + p.r + ':' + String(p.item || '');
    if (p && p.r4) return 'r4:' + p.r4 + ':' + String(p.item || '');
    return ':' + String((p && p.item) || '');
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

  function dropQueuedR4(r4, item) {
    queueSet(queueGet().filter(function (p) {
      return !(p && p.r4 === r4 && !p.r && p.item === item);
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


  function validateUrl() {
    var base = (typeof CHECKLIST_ENDPOINT === 'string' ? CHECKLIST_ENDPOINT : '').trim();
    return base ? base.replace(/\/+$/, '') + '/validate' : '';
  }

  var DID_KEY = 'hs-guest-did';
  function deviceId() {
    var v = storeGet(DID_KEY) || '';
    if (/^[A-Za-z0-9_-]{16,64}$/.test(v)) return v;
    var bytes = new Uint8Array(16);
    try { crypto.getRandomValues(bytes); } catch (e) {
      for (var i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    v = Array.prototype.map.call(bytes, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    storeSet(DID_KEY, v);
    return v;
  }

  var validateCache = {};
  // Resolves to 'ok' | 'unknown' | 'ambiguous' | 'limited' | 'unavailable' (never rejects).
  // limited / unavailable are not cached, so a later try after the cooldown can go through.
  function checkCode(kind, value) {
    var url = validateUrl();
    if (!url || (kind !== 'r' && kind !== 'r4') || typeof fetch !== 'function') return Promise.resolve('unavailable');
    var key = kind + ':' + value;
    if (validateCache[key]) return validateCache[key];
    var body = { did: deviceId() };
    body[kind] = value;
    var p = fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.json().then(function (j) { return { status: res.status, j: j || {} }; }).catch(function () {
        return { status: res.status, j: {} };
      });
    }).then(function (x) {
      var st = x.j && x.j.status;
      if (st === 'ok' || st === 'unknown' || st === 'ambiguous' || st === 'limited') return st;
      if (x.status === 429) return 'limited';
      return 'unavailable';
    }).catch(function () { return 'unavailable'; });
    validateCache[key] = p;
    p.then(function (st) { if (st === 'unavailable' || st === 'limited') delete validateCache[key]; });
    return p;
  }

  // What the guest typed: up to 10 letters/digits. kind 'r' = a full HM code, 'r4' = the last 4, '' = anything else.
  function parseCodeInput(raw) {
    var v = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    var kind = '';
    if (v.length === 10 && /^HM[A-Z0-9]{8}$/.test(v)) kind = 'r';
    else if (v.length === 4) kind = 'r4';
    return { v: v, kind: kind };
  }

  function pastedCode(clip) {
    var up = String(clip || '').toUpperCase();
    var m = /HM[A-Z0-9]{8}/.exec(up.replace(/[\s-]+/g, ''));
    if (m) return m[0];
    return up.replace(/[^A-Z0-9]/g, '').slice(-4);
  }

  function notifyDone(r, item, lang, text) {
    if (!endpointUrl()) return;
    if (r) {
      var body = payload(r, item, lang, text);
      postOne(body).then(function (res) {
        if (res.ok || DROP[res.status]) return;
        enqueue(body);
      }).catch(function () { enqueue(body); });
      return;
    }
    if (isValidR4(currentR4)) {
      var body4 = payloadR4(currentR4, item, lang, text);
      if (!CHECKLIST_R4_ENABLED) {
        enqueue(body4);
        return;
      }
      postOne(body4).then(function (res) {
        if (res.ok || DROP[res.status]) return;
        enqueue(body4);
      }).catch(function () { enqueue(body4); });
    }
  }

  // One flush per page load: try each unique queued item at most once.
  // Drop 200/400/403/413; on 429, 5xx, or network error stop and leave the rest queued.
  function flushQueue() {
    if (!endpointUrl()) return;
    var all = dedupeQueue(queueGet());
    var held = [];
    var q = [];
    all.forEach(function (p) {
      if (isR4Only(p) && !isValidR4(p.r4)) return; // drop invalid r4, do not retry
      if (!CHECKLIST_R4_ENABLED && isR4Only(p)) held.push(p);
      else q.push(p);
    });
    if (!q.length) { queueSet(held); return; }
    var save = function () { queueSet(held.concat(q)); };
    var next = function () {
      if (!q.length) { queueSet(held); return; }
      postOne(q[0]).then(function (res) {
        if (res.ok || DROP[res.status]) {
          q.shift();
          save();
          next();
        } else {
          save();
        }
      }).catch(function () { save(); });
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
    if (a.transport === 'car' && a.plate) {
      var plates = (a.plates && a.plates.length) ? a.plates : [a.plate];
      parts.push('plate=' + plates.map(machinePlate).join(','));
      if (plates.length > 1) parts.push('cars=' + plates.length);
    }
    if (a.eta) parts.push('eta=' + normTime(a.eta));
    if (a.guests) parts.push('guests=' + a.guests);
    return parts.join('; ').slice(0, 500);
  }
  function chipLabel(form, transport) {
    var c = form.querySelector('.hs-chip[data-transport="' + transport + '"]');
    return c ? c.textContent.replace(/\s+/g, ' ').trim() : transport;
  }
  function summary(a, form) {
    var parts = [chipLabel(form, a.transport)];
    if (a.transport === 'car' && a.plate) {
      var plates = (a.plates && a.plates.length) ? a.plates : [a.plate];
      parts.push(plates.map(displayPlate).join(', '));
    }
    if (a.eta) parts.push(normTime(a.eta));
    if (a.guests) parts.push('👥 ' + a.guests);
    return parts.join(' · ');
  }

  function setTransport(form, transport) {
    form.querySelectorAll('.hs-chip').forEach(function (c) {
      c.setAttribute('aria-pressed', c.getAttribute('data-transport') === transport ? 'true' : 'false');
    });
    var plateWrap = form.querySelector('.hs-arrival-plate');
    if (plateWrap) plateWrap.hidden = transport !== 'car';
    // t97u: Car chosen -> hide the other transport options, offer "Change transport".
    var carMode = transport === 'car' && !form.classList.contains('hs-show-modes');
    form.querySelectorAll('.hs-chip').forEach(function (c) {
      c.hidden = carMode && c.getAttribute('data-transport') !== 'car';
    });
    var chg = form.querySelector('.hs-change-transport');
    if (chg) chg.hidden = !carMode;
  }

  // A valid code is already known (opening gate, ?r=, or typed earlier) and was not rejected by the API.
  function knownCodeStored() {
    if (currentR && !rBad) return true;
    if (!currentR && isValidR4(currentR4) && !r4Bad) return true;
    return false;
  }

  function showBookingField(form, r) {
    // Once a valid reservation code is stored (gate, ?r=, earlier entry) the booking-code section is hidden,
    // so the guest is never asked for the code a second time. The stored code stays in the (hidden) input
    // and is still attached to the checklist POSTs via currentR / currentR4.
    // The field is shown only when no code is stored yet, or when the stored / ?r= code was rejected
    // (unknown / ambiguous) by /validate.
    var wrap = form.querySelector('.hs-arrival-booking');
    if (!wrap) return;
    var input = form.querySelector('[name="r4"], [name="booking"], #hs-booking');
    if (knownCodeStored()) {
      wrap.hidden = true;
      if (input) input.value = (currentR && !rBad) ? currentR : (currentR4 || '');
      return;
    }
    wrap.hidden = false;
    if (!input) return;
    if (r && !rBad) input.value = r;
    else if (!r) input.value = currentR4 || '';
    else if (!input.value) input.value = r; // unknown stored code: let the guest see and correct it
  }

  function fillForm(form, a) {
    a = a || {};
    setTransport(form, a.transport || '');
    var eta = form.querySelector('[name="eta"]');
    form.classList.remove('hs-show-modes');
    setTransport(form, a.transport || '');
    setPlates(form, (a.plates && a.plates.length) ? a.plates : (a.plate ? [a.plate] : []));
    if (eta) eta.value = normTime(a.eta || '');
    if (a.guests) setGuests(form, a.guests);
    else if (guestsDefault && !guestsTouched) setGuests(form, guestsDefault);
    else setGuests(form, guestsValue(form) || MIN_GUESTS);
    var err = form.querySelector('.hs-arrival-err');
    if (err) { err.hidden = true; err.textContent = ''; }
    showBookingField(form, currentR);
  }

  function readForm(form) {
    var chip = form.querySelector('.hs-chip[aria-pressed="true"]');
    var eta = form.querySelector('[name="eta"]');
    var plates = readPlates(form);
    var o = {
      transport: chip ? chip.getAttribute('data-transport') : '',
      plate: plates[0] || '',
      eta: eta ? normTime(eta.value) : ''
    };
    if (o.transport === 'car' && plates.length > 1) o.plates = plates;
    var g = guestsValue(form);
    if (g) o.guests = g;
    return o;
  }

  function validate(a, form) {
    if (!a.transport || !a.eta) return form.getAttribute('data-msg-details') || '';
    if (a.transport === 'car' && !readPlates(form).length) return form.getAttribute('data-msg-plate') || '';
    return '';
  }

  function setFormOpen(form, btn, open) {
    form.hidden = !open;
    var opener = (btn && btn.querySelector('.hs-check-open')) || btn;
    if (opener) opener.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (btn) btn.classList.toggle('is-open', !!open);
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

    var bookingInput = form.querySelector('[name="r4"], [name="booking"], #hs-booking');
    var codeMsg = form.querySelector('.hs-code-msg');
    var codeOk = form.querySelector('.hs-code-ok');
    var codeSeq = 0;
    var codeShown = { v: '', status: '' }; // last result shown, for the submit warning
    var warnedFor = null; // value the first Send tap already warned about
    var codeTimer = 0;

    function codeText(status) {
      if (status === 'unknown') return form.getAttribute('data-msg-code-unknown') || '';
      if (status === 'ambiguous') return form.getAttribute('data-msg-code-ambiguous') || '';
      if (status === 'limited') return form.getAttribute('data-msg-code-limited') || '';
      return '';
    }
    function showCode(status, v) {
      codeShown = { v: v || '', status: status || '' };
      var text = codeText(status);
      if (codeOk) codeOk.hidden = status !== 'ok';
      if (codeMsg) {
        codeMsg.hidden = !text;
        codeMsg.textContent = text;
      }
    }
    // final=true (blur / paste / debounce fired): check now if the value is complete.
    // Last-4 is debounced (~600ms) so typing a full HM code does not also spend a try on the first 4 characters.
    function evalCode(final) {
      if (!bookingInput) return;
      if (codeTimer) { clearTimeout(codeTimer); codeTimer = 0; }
      var p = parseCodeInput(bookingInput.value);
      var my = ++codeSeq;
      if (!p.v) { showCode('', ''); return; }
      if (!p.kind) {
        var bad = p.v.length === 10 || (final && p.v.length > 4);
        showCode(bad ? 'unknown' : '', p.v);
        return;
      }
      if (!final && p.kind === 'r4') {
        showCode('', p.v);
        codeTimer = setTimeout(function () { evalCode(true); }, 600);
        return;
      }
      showCode('', p.v);
      checkCode(p.kind, p.v).then(function (st) {
        if (my !== codeSeq && p.kind !== 'r') return;
        // A later keystroke can bump codeSeq; still show the result if the field still holds this complete value.
        var now = parseCodeInput(bookingInput.value);
        if (now.v !== p.v) return;
        showCode(st === 'unavailable' ? '' : st, p.v);
        if (st === 'ok') refreshGuestsDefault(form, p.kind === 'r' ? 'r' : '4', p.v, p.v);
        else renderStayCard(form, null);
      });
    }
    function syncCodeField(raw) {
      var p = parseCodeInput(raw);
      bookingInput.value = p.v;
      r4Bad = false;
      if (p.kind === 'r4') adoptR4(p.v);
      else clearR4();
      warnedFor = null;
      var err = form.querySelector('.hs-arrival-err');
      if (err && err.getAttribute('data-code-warn')) { err.hidden = true; err.textContent = ''; err.removeAttribute('data-code-warn'); }
      if (!p.kind) { ++staySeq; renderStayCard(form, null); }
      evalCode(false);
      return p.v;
    }

    if (bookingInput) {
      bookingInput.addEventListener('input', function () {
        syncCodeField(this.value);
      });
      bookingInput.addEventListener('blur', function () { evalCode(true); });
      bookingInput.addEventListener('paste', function (ev) {
        ev.preventDefault();
        var clip = '';
        try { clip = (ev.clipboardData || window.clipboardData).getData('text') || ''; } catch (e) {}
        syncCodeField(pastedCode(clip));
      });
      // Show the verdict for a code we already hold (stored last 4, or a full ?r= the API does not know).
      if (currentR) {
        checkCode('r', currentR).then(function (st) {
          if (st !== 'unknown') return;
          rBad = true;
          showBookingField(form, currentR);
          showCode('unknown', currentR);
        });
      } else if (isValidR4(currentR4)) {
        var stored4 = currentR4;
        checkCode('r4', stored4).then(function (st) {
          if (currentR || currentR4 !== stored4) return;
          if (st !== 'unknown' && st !== 'ambiguous') return;
          r4Bad = true;
          showBookingField(form, currentR);
          showCode(st, stored4);
        });
      }
    }

    form.querySelectorAll('.hs-chip').forEach(function (chip) {
      chip.addEventListener('click', function () {
        form.classList.remove('hs-show-modes');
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
    bindPlateUpper(plateInput);

    // t97u: change transport -> show all options again
    var chgBtn = form.querySelector('.hs-change-transport');
    if (chgBtn) {
      chgBtn.addEventListener('click', function () {
        form.classList.add('hs-show-modes');
        setTransport(form, 'car');
        var other = form.querySelector('.hs-chip[data-transport="plane"]');
        if (other) { try { other.focus(); } catch (e) {} }
      });
    }
    // t97u: + Add car (up to 5)
    var addBtn = form.querySelector('.hs-add-car');
    if (addBtn) {
      addBtn.addEventListener('click', function () {
        var inp = addCarRow(form, '');
        if (inp) { try { inp.focus(); } catch (e) {} }
      });
    }
    // t97u: guests − / +
    var minus = form.querySelector('.hs-step-minus');
    var plus = form.querySelector('.hs-step-plus');
    if (minus) minus.addEventListener('click', function () { guestsTouched = true; setGuests(form, guestsValue(form) - 1); });
    if (plus) plus.addEventListener('click', function () { guestsTouched = true; setGuests(form, guestsValue(form) + 1); });
    (function () {
      var savedG = loadArrival(currentR);
      if (savedG && savedG.guests) { guestsTouched = true; setGuests(form, savedG.guests); }
      else setGuests(form, MIN_GUESTS);
      if (currentR && !rBad) refreshGuestsDefault(form, 'r', currentR);
      else if (!currentR && isValidR4(currentR4)) refreshGuestsDefault(form, '4', currentR4);
    })();

    var opener = btn.querySelector('.hs-check-open') || btn;
    opener.addEventListener('click', function () {
      var open = form.hidden;
      setFormOpen(form, btn, open);
      if (open) { fillForm(form, loadArrival(currentR)); if (bookingInput && !currentR) evalCode(false); }
    });

    // t102u: Refresh -> clear everything (code, stay card, transport, plates, ETA, guests, saved state).
    var refreshBtn = form.querySelector('.hs-arrival-refresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', function () {
        try {
          var dead = [];
          for (var i = 0; i < localStorage.length; i++) {
            var k = localStorage.key(i);
            if (k && (k === GUEST_KEY || k === R4_KEY || k.indexOf(ARRIVAL_PREFIX) === 0)) dead.push(k);
          }
          dead.forEach(function (k) { localStorage.removeItem(k); });
        } catch (e) {}
        currentR = ''; currentR4 = ''; rBad = false; r4Bad = false;
        try { document.documentElement.removeAttribute('data-hs-r'); } catch (e) {}
        try {
          var u = new URL(location.href);
          if (u.searchParams.has('r')) { u.searchParams.delete('r'); history.replaceState(null, '', u.toString()); }
        } catch (e) {}
        for (var ck in stayCache) delete stayCache[ck];
        for (var vk in validateCache) delete validateCache[vk];
        ++staySeq; ++codeSeq;
        if (codeTimer) { clearTimeout(codeTimer); codeTimer = 0; }
        guestsTouched = false; guestsDefault = 0; guestsFor = '';
        warnedFor = null;
        if (bookingInput) bookingInput.value = '';
        showCode('', '');
        renderStayCard(form, null);
        refreshBoatCard();
        form.classList.remove('hs-show-modes');
        setTransport(form, '');
        setPlates(form, []);
        var eta = form.querySelector('[name="eta"]');
        if (eta) eta.value = '';
        setGuests(form, MIN_GUESTS);
        var err = form.querySelector('.hs-arrival-err');
        if (err) { err.hidden = true; err.textContent = ''; err.removeAttribute('data-code-warn'); }
        try {
          var dk = [];
          for (var si = 0; si < localStorage.length; si++) { var sk = localStorage.key(si); if (sk && sk.indexOf(STATE_PREFIX) === 0) dk.push(sk); }
          dk.forEach(function (sk) { var o = {}; try { o = JSON.parse(localStorage.getItem(sk)) || {}; } catch (e) {} delete o['1']; localStorage.setItem(sk, JSON.stringify(o)); });
        } catch (e) {}
        delete st['1'];
        saveState('', st);
        apply(btn, false);
        if (label) label.textContent = label.getAttribute('data-default-label') || label.textContent;
        setFormOpen(form, btn, true);
        showBookingField(form, currentR); // no code stored any more: offer the code field again
        syncUnlock(root);
        if (bookingInput) { try { bookingInput.focus(); } catch (e) {} }
      });
    }

    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var a = readForm(form);
      var err = form.querySelector('.hs-arrival-err');
      var msg = validate(a, form);
      if (msg) {
        if (err) { err.hidden = false; err.textContent = msg; }
        return;
      }
      if (err) { err.hidden = true; err.textContent = ''; err.removeAttribute('data-code-warn'); }
      if (bookingInput) {
        var wrapEl = form.querySelector('.hs-arrival-booking');
        var shown = wrapEl && !wrapEl.hidden;
        var typed = parseCodeInput(bookingInput.value);
        if (shown && typed.v) {
          // Warn once (first Send tap) about a code the API does not know; the second tap sends as before.
          var bad = !typed.kind || (codeShown.v === typed.v && (codeShown.status === 'unknown' || codeShown.status === 'ambiguous'));
          if (bad && warnedFor !== typed.v) {
            warnedFor = typed.v;
            if (!typed.kind) showCode('unknown', typed.v);
            if (err) {
              err.hidden = false;
              err.setAttribute('data-code-warn', '1');
              err.textContent = form.getAttribute('data-msg-code-anyway') || '';
            }
            try { bookingInput.focus(); } catch (e) {}
            return;
          }
          if (typed.kind === 'r') {
            adoptGuestId(typed.v);
            rBad = false;
          } else if (typed.kind === 'r4') {
            if (rBad && currentR) {
              currentR = '';
              try { localStorage.removeItem(GUEST_KEY); } catch (e) {}
              try { document.documentElement.removeAttribute('data-hs-r'); } catch (e) {}
              rBad = false;
            }
            adoptR4(typed.v);
          } else {
            clearR4();
          }
        } else if (!shown) {
          // Code section hidden: the stored code (full r or last 4) is kept and sent as is.
        } else if (!currentR) {
          if (isValidR4(typed.v)) adoptR4(typed.v);
          else clearR4();
        }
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
      syncUnlock(root);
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
    root.querySelectorAll('.hs-tick').forEach(function (tick) {
      var item = tick.getAttribute('data-item');
      if (!item) return;
      var btn = root.querySelector('.hs-check[data-item="' + item + '"]');
      apply(btn, !!st[item]);
      tick.addEventListener('change', function () {
        var done = !!tick.checked;
        apply(btn, done);
        st[item] = done;
        saveState(currentR, st);
        var n = parseInt(item, 10);
        if (isNaN(n)) n = item;
        // Item 1 is POSTed from the arrival form (with the text payload).
        // A manual tick only unlocks the page; unchecking still drops a queued post.
        if (item !== '1' && done) notifyDone(currentR, n, lang);
        else if (!done && currentR) dropQueued(currentR, n);
        else if (!done && currentR4) dropQueuedR4(currentR4, n);
        syncUnlock(root);
      });
    });
    // Items 2/3 without a surviving checkbox still toggle from the row (older HTML).
    root.querySelectorAll('.hs-check').forEach(function (btn) {
      var item = btn.getAttribute('data-item');
      if (item === '1' || item === '4') return;
      if (btn.querySelector('.hs-tick')) return;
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
        else if (currentR4) dropQueuedR4(currentR4, n);
        syncUnlock(root);
      });
    });
    initToilet(root, st);
    syncUnlock(root, true);
  }

  // Box 4: toilet instructions. Opens inline; the "I have read" button turns the box green.
  // Item 4 is POSTed like items 2/3 when a guest id is known (t90u); no text.
  function initToilet(root, st) {
    var btn = root.querySelector('.hs-check[data-item="4"]');
    var panel = root.querySelector('.hs-toilet');
    if (!btn || !panel) return;
    var opener = btn.querySelector('.hs-check-open') || btn;
    var read = panel.querySelector('.hs-toilet-read');
    var lang = root.getAttribute('data-lang') || document.documentElement.lang || '';
    apply(btn, !!st['4']);
    opener.addEventListener('click', function () {
      var open = panel.hidden;
      panel.hidden = !open;
      opener.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.classList.toggle('is-open', !!open);
    });
    if (read) {
      read.addEventListener('click', function () {
        st['4'] = true;
        saveState(currentR, st);
        notifyDone(currentR, 4, lang);
        apply(btn, true);
        panel.hidden = true;
        opener.setAttribute('aria-expanded', 'false');
        btn.classList.remove('is-open');
        syncUnlock(root);
      });
    }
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
    var opt = sel && sel.options[sel.selectedIndex];
    var lab = document.querySelector('label[for="hs-need-lang"]');
    if (lab && opt && opt.getAttribute('data-lang-label')) {
      lab.textContent = opt.getAttribute('data-lang-label');
    }
    try { document.documentElement.dir = (lang === 'ar' || lang === 'he') ? 'rtl' : 'ltr'; } catch (e) {}
    var btn = document.getElementById('hs-open-guide');
    if (btn) {
      btn.setAttribute('href', lang + '/start-here/');
      if (opt && opt.getAttribute('data-open')) btn.textContent = opt.getAttribute('data-open');
    }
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
  }


  function isEmbedPage() {
    return !!(document.body && document.body.classList.contains('hs-embed'));
  }

  function closeParkingLightbox() {
    var box = document.getElementById('hs-lightbox');
    if (box) box.setAttribute('hidden', '');
    try { document.body.style.overflow = ''; } catch (e) {}
  }

  function openParkingLightbox(src, alt) {
    var box = document.getElementById('hs-lightbox');
    if (!box) {
      box = document.createElement('div');
      box.id = 'hs-lightbox';
      box.className = 'hs-lightbox';
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');
      box.innerHTML = '<img alt="">';
      box.addEventListener('click', function () { closeParkingLightbox(); });
      document.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape') closeParkingLightbox();
      });
      document.body.appendChild(box);
    }
    var img = box.querySelector('img');
    if (img) { img.src = src; img.alt = alt || ''; }
    box.removeAttribute('hidden');
    try { document.body.style.overflow = 'hidden'; } catch (e) {}
  }

  function bindParkingThumbs() {
    document.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('a.hs-park-thumb');
      if (!a) return;
      if (isEmbedPage()) return;
      var href = a.getAttribute('href');
      if (!href) return;
      e.preventDefault();
      var img = a.querySelector('img');
      openParkingLightbox(href, img ? img.getAttribute('alt') : '');
    });
  }

  function welcomeLangs() {
    var pack = window.HS_WELCOME_STRINGS || {};
    return Object.keys(pack);
  }

  function applyWelcomeStrings(lang) {
    var pack = (window.HS_WELCOME_STRINGS || {})[lang] || (window.HS_WELCOME_STRINGS || {}).en || {};
    document.querySelectorAll('[data-i18n]').forEach(function (el) {
      var k = el.getAttribute('data-i18n');
      if (k && pack[k]) el.textContent = pack[k];
    });
    try {
      document.documentElement.lang = lang;
      document.documentElement.dir = (lang === 'ar' || lang === 'he') ? 'rtl' : 'ltr';
    } catch (e) {}
    return pack;
  }

  function burstConfetti(anchor) {
    var box = document.getElementById('welcome-confetti');
    if (!box) return;
    var rect = (anchor && anchor.getBoundingClientRect) ? anchor.getBoundingClientRect() : {left: window.innerWidth / 2, top: 120, width: 0, height: 0};
    var cx = rect.left + rect.width / 2;
    var cy = rect.top + Math.min(rect.height / 2, 24);
    var colors = ['#f5c518', '#ff7043', '#66bb6a', '#42a5f5', '#fff', '#ec407a', '#ab47bc'];
    for (var i = 0; i < 18; i++) {
      var bit = document.createElement('span');
      bit.className = 'welcome-bit';
      bit.style.left = cx + 'px';
      bit.style.top = cy + 'px';
      bit.style.background = colors[i % colors.length];
      var dx = (Math.random() * 160 - 80) + 'px';
      var dy = (Math.random() * 140 + 40) + 'px';
      bit.style.setProperty('--dx', dx);
      bit.style.setProperty('--dy', dy);
      box.appendChild(bit);
      (function (el) { setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 850); })(bit);
    }
  }

  function markWelcomeStep(el, done, celebrate) {
    if (!el) return;
    var was = el.classList.contains('is-done');
    el.setAttribute('aria-pressed', done ? 'true' : 'false');
    el.classList.toggle('is-done', !!done);
    if (done && celebrate && !was) {
      el.classList.remove('pop');
      void el.offsetWidth;
      el.classList.add('pop');
      burstConfetti(el);
    }
  }

  function isFramed() {
    try { return window.self !== window.top; } catch (e) { return true; }
  }

  function guideUrlWithR(r) {
    var base = (typeof window.HS_GUIDE_URL === 'string' && window.HS_GUIDE_URL) || (location.origin + location.pathname.replace(/welcome\/?$/, ''));
    try {
      var u = new URL(base, location.href);
      if (r) u.searchParams.set('r', r);
      return u.href;
    } catch (e) { return base; }
  }

  function initWelcome() {
    if (!document.body || !document.body.classList.contains('welcome-steps-page')) return false;
    var supported = welcomeLangs();
    var lang = pickBrowserLang(supported.length ? supported : ['en']);
    var pack = applyWelcomeStrings(lang);
    var loading = document.getElementById('welcome-loading');
    var play = document.getElementById('welcome-play');
    var stepArrive = document.getElementById('welcome-step-arrive');
    var stepPlate = document.getElementById('welcome-step-plate');
    var stepSave = document.getElementById('welcome-step-save');
    var plateWrap = document.getElementById('welcome-plate');
    var plateInput = document.getElementById('welcome-plate-input');
    var bookingWrap = document.getElementById('welcome-booking');
    var bookingInput = document.getElementById('welcome-booking-input');
    var goBtn = document.getElementById('welcome-go');
    var plain = document.getElementById('welcome-plain');
    var hold = '';
    try { hold = (new URLSearchParams(location.search).get('hold') || '').trim(); } catch (e) {}

    var st = loadState(currentR);
    var saved = loadArrival(currentR);

    function selectedTransport() {
      var chip = document.querySelector('#welcome-chips .hs-chip[aria-pressed="true"]');
      return chip ? chip.getAttribute('data-transport') : '';
    }

    function setTransportUI(transport) {
      document.querySelectorAll('#welcome-chips .hs-chip').forEach(function (c) {
        c.setAttribute('aria-pressed', c.getAttribute('data-transport') === transport ? 'true' : 'false');
      });
      if (plateWrap) plateWrap.hidden = transport !== 'car';
    }

    function arrivalReady() {
      var t = selectedTransport();
      if (!t) return false;
      if (t === 'car' && !machinePlate(plateInput ? plateInput.value : '')) return false;
      return true;
    }

    function currentArrival() {
      var prev = loadArrival(currentR) || {};
      return {
        transport: selectedTransport(),
        plate: plateInput ? displayPlate(plateInput.value) : '',
        eta: prev.eta || ''
      };
    }

    function syncArrival(celebrate) {
      var a = currentArrival();
      saveArrival(currentR, a);
      var ready = arrivalReady();
      st['1'] = ready;
      saveState(currentR, st);
      markWelcomeStep(stepArrive, !!a.transport, celebrate && !!a.transport);
      markWelcomeStep(stepPlate, a.transport === 'car' && !!machinePlate(a.plate), celebrate && a.transport === 'car');
      if (ready) notifyDone(currentR, 1, lang, arrivalText(a));
      return ready;
    }

    function setBookingVisible() {
      if (!bookingWrap) return;
      // Hide the last-4 field when any valid code (full r or last 4) is already stored, e.g. from the opening gate.
      var known = (!!currentR && !rBad) || (!currentR && isValidR4(currentR4) && !r4Bad);
      bookingWrap.hidden = known;
      if (bookingInput && !currentR) bookingInput.value = currentR4 || '';
    }

    function setGuideHrefs() {
      var url = guideUrlWithR(currentR);
      if (goBtn) goBtn.href = url;
      if (plain) plain.href = url;
    }

    if (saved.transport) {
      setTransportUI(saved.transport);
      if (plateInput) plateInput.value = displayPlate(saved.plate || '');
      markWelcomeStep(stepArrive, true, false);
      if (saved.transport === 'car' && machinePlate(saved.plate)) markWelcomeStep(stepPlate, true, false);
    }
    if (st['2']) markWelcomeStep(stepSave, true, false);
    setBookingVisible();
    setGuideHrefs();

    document.querySelectorAll('#welcome-chips .hs-chip').forEach(function (chip) {
      chip.addEventListener('click', function () {
        setTransportUI(chip.getAttribute('data-transport'));
        if (chip.getAttribute('data-transport') === 'car' && plateInput) {
          try { plateInput.focus(); } catch (e) {}
        }
        syncArrival(true);
      });
    });

    if (stepArrive) {
      stepArrive.addEventListener('click', function () {
        var first = document.querySelector('#welcome-chips .hs-chip');
        if (first) first.focus();
      });
    }

    if (plateInput) {
      plateInput.addEventListener('input', function () {
        var s = this.selectionStart, e = this.selectionEnd, v = this.value.toUpperCase();
        this.value = v;
        try { this.setSelectionRange(s, e); } catch (err) {}
        if (machinePlate(v)) syncArrival(true);
        else markWelcomeStep(stepPlate, false, false);
      });
    }
    if (stepPlate) {
      stepPlate.addEventListener('click', function () {
        if (machinePlate(plateInput && plateInput.value)) syncArrival(true);
        else if (plateInput) {
          try { plateInput.focus(); } catch (e) {}
        }
      });
    }

    if (bookingInput) {
      var syncR4Field = function (raw) {
        var next = normR4(raw);
        bookingInput.value = next;
        if (isValidR4(next)) adoptR4(next);
        else clearR4();
        setGuideHrefs();
        return next;
      };
      bookingInput.addEventListener('input', function () { syncR4Field(this.value); });
      bookingInput.addEventListener('paste', function (ev) {
        ev.preventDefault();
        var clip = '';
        try { clip = (ev.clipboardData || window.clipboardData).getData('text') || ''; } catch (e) {}
        var alnum = String(clip).toUpperCase().replace(/[^A-Z0-9]/g, '');
        syncR4Field(alnum.slice(-4));
      });
    }

    if (stepSave) {
      stepSave.addEventListener('click', function () {
        var done = stepSave.getAttribute('aria-pressed') !== 'true';
        st['2'] = done;
        saveState(currentR, st);
        markWelcomeStep(stepSave, done, done);
        if (done) notifyDone(currentR, 2, lang);
        else if (currentR) dropQueued(currentR, 2);
        else if (currentR4) dropQueuedR4(currentR4, 2);
      });
    }

    function goToGuide(ev) {
      setGuideHrefs();
      var url = guideUrlWithR(currentR);
      if (!isFramed()) {
        if (ev) ev.preventDefault();
        location.href = url;
        return;
      }
      try {
        window.top.location.href = url;
        if (ev) ev.preventDefault();
      } catch (err) {
        try { window.open(url, '_blank', 'noopener'); if (ev) ev.preventDefault(); } catch (e2) {
          if (goBtn) { goBtn.target = '_blank'; goBtn.rel = 'noopener'; }
        }
      }
    }
    if (goBtn) goBtn.addEventListener('click', goToGuide);

    function reveal() {
      if (loading) loading.hidden = true;
      if (play) play.hidden = false;
    }
    if (hold === 'loading') {
      if (play) play.hidden = true;
      if (loading) loading.hidden = false;
    } else if (hold === 'steps') {
      reveal();
    } else {
      setTimeout(reveal, 1400);
    }
    return true;
  }

  // ---- Entry gate: reservation code + houseboat rules agreement (free parking & free Wi-Fi) ----
  var GATE_KEY = 'hs-gate-unlock';
  var GATE_SYNC_KEY = 'hs-gate-rules-synced';

  function gateNorm(v) {
    return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  }
  function gateSameCode(a, b) {
    a = gateNorm(a); b = gateNorm(b);
    if (!a || !b) return false;
    if (a === b) return true;
    if (a.length === 4 && b.length > 4 && b.slice(-4) === a) return true;
    if (b.length === 4 && a.length > 4 && a.slice(-4) === b) return true;
    return false;
  }
  function gateExempt() {
    var p = '';
    try { p = location.pathname || ''; } catch (e) {}
    p = p.replace(/\/index\.html$/, '').replace(/\/+$/, '');
    if (/\/(checklist-embed|welcome|welcome-steps|checkin)$/.test(p)) return true;
    if (/\/(wifi-water-etc\/blackout-first-aid|urgentcontact|firemen-police-ambulance|houseboat-rules)$/.test(p)) return true;
    if (document.body && (document.body.classList.contains('hs-embed') || document.body.classList.contains('page-blackout'))) return true;
    return false;
  }
  function gateCurrentCode() {
    var q = '';
    try { q = queryR(location.search); } catch (e) {}
    return gateNorm(q) || gateNorm(storeGet(GUEST_KEY)) || gateNorm(storeGet(R4_KEY));
  }
  function gateUnlocked() {
    var u = null;
    try { u = JSON.parse(storeGet(GATE_KEY) || 'null'); } catch (e) { u = null; }
    if (!u || !u.rules || !u.code) return false;
    return gateSameCode(u.code, gateCurrentCode());
  }
  function gateSetLocked(locked) {
    var h = document.documentElement;
    if (locked) h.classList.add('hs-gate-lock');
    else h.classList.remove('hs-gate-lock');
  }
  function gateLang() {
    var mount = document.getElementById('hs-checklist-mount');
    if (mount && mount.getAttribute('data-active-lang')) return mount.getAttribute('data-active-lang');
    var copy = document.querySelector('#hs-gate .hs-gate-copy');
    return (copy && copy.getAttribute('data-gate-lang')) || document.documentElement.lang || 'en';
  }

  // Mark checklist item 3 (houseboat rules) done for this code and report it once to the checklist API.
  function gateMarkRules(lang) {
    var st = loadState(currentR);
    var already = !!st['3'];
    if (!already) {
      st['3'] = true;
      saveState(currentR, st);
    }
    var id = currentR || (isValidR4(currentR4) ? 'r4:' + currentR4 : '');
    var synced = storeGet(GATE_SYNC_KEY) || '';
    if (id && (!already || synced !== id)) {
      notifyDone(currentR, 3, lang);
      storeSet(GATE_SYNC_KEY, id);
    }
    var root = document.querySelector('.hs-checklist');
    if (root) {
      var tick = root.querySelector('.hs-tick[data-item="3"]');
      var btn = root.querySelector('.hs-check[data-item="3"]');
      if (tick) tick.checked = true;
      apply(btn, true);
      syncUnlock(root, true);
    }
  }

  function gateFillBooking() {
    var input = document.querySelector('#hs-booking');
    if (!input) return;
    if (currentR) input.value = currentR;
    else if (isValidR4(currentR4)) input.value = currentR4;
  }

  function initGate() {
    var gate = document.getElementById('hs-gate');
    if (!gate || gateExempt()) {
      if (gate && gate.parentNode) gate.parentNode.removeChild(gate);
      gateSetLocked(false);
      return;
    }
    if (gateUnlocked()) {
      gateSetLocked(false);
      gate.hidden = true;
      // Keep item 3 in sync for guests who unlocked earlier (e.g. the report was queued offline).
      return;
    }
    gate.hidden = false;
    gateSetLocked(true);

    var state = { accepted: false, checking: false, value: '', status: '', seq: 0, timer: 0 };

    function els() {
      return {
        input: gate.querySelector('#hs-gate-code'),
        ok: gate.querySelector('.hs-gate-ok'),
        msg: gate.querySelector('.hs-gate-msg'),
        checking: gate.querySelector('.hs-gate-checking'),
        agree: gate.querySelector('#hs-gate-agree'),
        go: gate.querySelector('.hs-gate-go')
      };
    }
    function msgText(status) {
      if (status === 'unknown' || status === 'ambiguous' || status === 'limited') {
        var copy = gate.querySelector('.hs-gate-copy');
        return (copy && copy.getAttribute('data-msg-code-' + status)) || gate.getAttribute('data-msg-code-' + status) || '';
      }
      return '';
    }
    function render() {
      var e = els();
      if (e.ok) e.ok.hidden = state.status !== 'ok';
      var text = msgText(state.status);
      if (e.msg) { e.msg.hidden = !text; e.msg.textContent = text; }
      if (e.checking) e.checking.hidden = !state.checking;
      if (e.go) e.go.disabled = !(state.accepted && e.agree && e.agree.checked && !state.checking);
    }
    function showStatus(status) {
      state.status = status;
      render();
    }

    function evaluate(final) {
      var e = els();
      if (!e.input) return;
      if (state.timer) { clearTimeout(state.timer); state.timer = 0; }
      var p = parseCodeInput(e.input.value);
      var my = ++state.seq;
      state.accepted = false;
      state.checking = false;
      state.value = p.v;
      if (!p.v) { showStatus(''); return; }
      if (!p.kind) {
        var bad = p.v.length === 10 || (final && p.v.length > 4);
        showStatus(bad ? 'unknown' : '');
        return;
      }
      if (!final && p.kind === 'r4') {
        showStatus('');
        state.timer = setTimeout(function () { evaluate(true); }, 700);
        return;
      }
      state.checking = true;
      showStatus('');
      checkCode(p.kind, p.v).then(function (st) {
        var nowEl = els().input;
        var now = parseCodeInput(nowEl ? nowEl.value : '');
        if (now.v !== p.v) return;
        if (my !== state.seq && p.kind !== 'r') return;
        state.checking = false;
        if (st === 'ok') {
          state.accepted = true;
          showStatus('ok');
        } else if (st === 'unavailable') {
          // API down / offline: a syntactically valid code is enough, so real guests are never locked out.
          state.accepted = true;
          showStatus('');
        } else {
          state.accepted = false;
          showStatus(st); // unknown | ambiguous | limited
        }
      });
    }

    function syncField(raw) {
      var e = els();
      var p = parseCodeInput(raw);
      if (e.input) e.input.value = p.v;
      evaluate(false);
    }

    function bindCopy() {
      var e = els();
      if (!e.input) return;
      e.input.addEventListener('input', function () { syncField(this.value); });
      e.input.addEventListener('blur', function () { evaluate(true); });
      e.input.addEventListener('paste', function (ev) {
        ev.preventDefault();
        var clip = '';
        try { clip = (ev.clipboardData || window.clipboardData).getData('text') || ''; } catch (err) {}
        syncField(pastedCode(clip));
        evaluate(true);
      });
      e.input.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          evaluate(true);
          var g = els().go;
          if (g && !g.disabled) g.click();
        }
      });
      if (e.agree) e.agree.addEventListener('change', render);
      if (e.go) e.go.addEventListener('click', unlock);
      // Pre-fill: ?r= in the URL, else a code already saved on this device.
      var pre = '';
      var q = '';
      try { q = queryR(location.search); } catch (err) {}
      if (q) pre = parseCodeInput(q).v;
      if (!pre && currentR) pre = currentR;
      if (!pre && isValidR4(currentR4)) pre = currentR4;
      if (!pre) {
        var u = null;
        try { u = JSON.parse(storeGet(GATE_KEY) || 'null'); } catch (err) {}
        if (u && u.code) pre = parseCodeInput(u.code).v;
      }
      if (pre) {
        e.input.value = pre;
        evaluate(true);
      } else {
        render();
      }
    }

    function unlock() {
      var e = els();
      if (!e.go || e.go.disabled || !state.accepted || !e.agree || !e.agree.checked) return;
      var p = parseCodeInput(e.input ? e.input.value : '');
      if (!p.kind) return;
      if (p.kind === 'r') {
        if (currentR && currentR !== p.v) {
          // Guest typed a different full code than the one stored: use the new one.
          currentR = '';
        }
        adoptGuestId(p.v);
        clearR4();
        rBad = false;
      } else {
        if (currentR && !gateSameCode(currentR, p.v)) {
          currentR = '';
          try { localStorage.removeItem(GUEST_KEY); } catch (err) {}
          try { document.documentElement.removeAttribute('data-hs-r'); } catch (err) {}
        }
        if (!(currentR && gateSameCode(currentR, p.v))) adoptR4(p.v);
      }
      var lang = gateLang();
      storeSet(GATE_KEY, JSON.stringify({
        code: p.kind === 'r' ? p.v : (currentR || p.v),
        kind: p.kind,
        rules: true,
        status: state.status === 'ok' ? 'ok' : 'unverified',
        ts: new Date().toISOString()
      }));
      gateMarkRules(lang);
      gateFillBooking();
      var r = currentR;
      if (r) {
        try { document.documentElement.setAttribute('data-hs-r', r); } catch (err) {}
        keepROnLinks(r);
      }
      gateSetLocked(false);
      gate.hidden = true;
      try { window.scrollTo(0, 0); } catch (err) {}
      refreshBoatCard();
    }

    // Root chooser: its own language dropdown at the top of the gate, synced with the page dropdown.
    function applyRootLang(lang) {
      var tpl = gate.querySelector('template[data-hs-gate-lang="' + lang + '"]') || gate.querySelector('template[data-hs-gate-lang="en"]');
      var mount = document.getElementById('hs-gate-copy-mount');
      if (!tpl || !mount) return;
      var prev = els();
      var keepVal = prev.input ? prev.input.value : '';
      var keepAgree = prev.agree ? prev.agree.checked : false;
      var keepOpen = !!(mount.querySelector('.hs-gate-rules') && mount.querySelector('.hs-gate-rules').open);
      mount.innerHTML = '';
      mount.appendChild(tpl.content.cloneNode(true));
      var copy = mount.querySelector('.hs-gate-copy');
      var code = copy && copy.getAttribute('data-gate-lang');
      var msgs = gate.querySelector('template[data-hs-gate-lang="' + code + '"]');
      // Localized validation messages follow the chosen language (stored on each template copy).
      if (copy) {
        gate.setAttribute('dir', copy.getAttribute('dir') || 'ltr');
      }
      var e = els();
      if (e.input && keepVal) e.input.value = keepVal;
      if (e.agree) e.agree.checked = keepAgree;
      var det = mount.querySelector('.hs-gate-rules');
      if (det && keepOpen) det.open = true;
      bindCopy();
      if (e.input && e.input.value) evaluate(true);
      var lab = gate.querySelector('.hs-gate-lang-label');
      var rootSel = document.getElementById('hs-need-lang');
      if (lab && rootSel && rootSel.options[rootSel.selectedIndex]) {
        lab.textContent = rootSel.options[rootSel.selectedIndex].getAttribute('data-lang-label') || lab.textContent;
      }
      var gsel = document.getElementById('hs-gate-lang');
      if (gsel && code && gsel.value !== code) gsel.value = code;
    }

    var rootSel = document.getElementById('hs-need-lang');
    var gateSel = null;
    if (gateSel && rootSel) {
      var active = gateLang();
      if (active && active !== 'en') applyRootLang(active);
      else bindCopy();
      gateSel.value = rootSel.value || active || 'en';
      gateSel.addEventListener('change', function () {
        rootSel.value = gateSel.value;
        try { rootSel.dispatchEvent(new Event('change')); } catch (err) {
          var ev = document.createEvent('HTMLEvents'); ev.initEvent('change', true, false); rootSel.dispatchEvent(ev);
        }
        applyRootLang(gateSel.value);
      });
      rootSel.addEventListener('change', function () {
        if (gateSel.value !== rootSel.value) gateSel.value = rootSel.value;
        applyRootLang(rootSel.value);
      });
    } else {
      bindCopy();
    }
    try {
      var first = els().input;
      if (first && !first.value) first.focus({ preventScroll: true });
    } catch (err) {}
  }

  // ---- AAC-75: arrival-day card at the top of every guide page: houseboat name + door / lockbox code ----
  // Uses the same stored booking code and the same /guests fetch + stayCache as the arrival form's stay card,
  // so it adds no extra API calls when the form is on the page too. Shows nothing when no code is stored,
  // the API does not know the stay (e.g. houses), or the request fails. Never blocks the page.
  var BOAT_CARD_ID = 'hs-boat-card';
  var BOAT_CARD_FALLBACK = {
    boat: 'Your houseboat: {name}',
    code: 'Door / lockbox code: {code}',
    diff: "Please note: the gate code and the door / lockbox code are different, so please don't mix them up.",
    locked: '🔒 Your door code will appear here at 12:00 (Prague time) on your arrival day.'
  };
  var boatCardInfo = null;
  var boatCardSeq = 0;

  function boatCardSkipPage() {
    var p = '';
    try { p = location.pathname.replace(/\/index\.html$/, '').replace(/\/+$/, ''); } catch (e) { return true; }
    // Not guide pages: the archived welcome animation, the check-in rules flow.
    return /\/(welcome|welcome-steps|checkin)$/.test(p);
  }

  function boatCardStrings() {
    var box = document.getElementById('hs-boat-card-i18n');
    var el = null;
    if (box) {
      var lang = '';
      try { lang = gateLang(); } catch (e) { lang = ''; }
      el = (lang && box.querySelector('[data-hs-boat-lang="' + lang.replace(/"/g, '') + '"]')) ||
        (box.hasAttribute('data-msg-boat-card-boat') ? box : null) ||
        box.querySelector('[data-hs-boat-lang="en"]');
    }
    var out = {};
    for (var k in BOAT_CARD_FALLBACK) {
      out[k] = (el && el.getAttribute('data-msg-boat-card-' + k)) || BOAT_CARD_FALLBACK[k];
    }
    return out;
  }

  // Fill el with a template, putting the placeholder value in a <strong> (text only, never HTML).
  function boatCardFill(el, tpl, ph, value, strongClass) {
    el.textContent = '';
    var i = ph ? tpl.indexOf(ph) : -1;
    if (i === -1 || !value) {
      el.textContent = value ? tpl : tpl.replace(ph, '').replace(/\s*[:：]\s*$/, '');
      return;
    }
    el.appendChild(document.createTextNode(tpl.slice(0, i)));
    var b = document.createElement('strong');
    if (strongClass) b.className = strongClass;
    if (strongClass === 'hs-boat-card-code') b.setAttribute('dir', 'ltr');
    b.textContent = value;
    el.appendChild(b);
    el.appendChild(document.createTextNode(tpl.slice(i + ph.length)));
  }

  function boatCardHost() {
    var main = document.querySelector('.wrap > main') || document.querySelector('main');
    if (main) return { parent: main, before: main.firstChild };
    var embed = document.getElementById('hs-checklist-mount');
    if (embed && embed.parentNode) return { parent: embed.parentNode, before: embed };
    return { parent: document.body, before: document.body.firstChild };
  }

  function renderBoatCard(info) {
    boatCardInfo = info || null;
    var card = document.getElementById(BOAT_CARD_ID);
    var unlocked = !!(info && info.entry_code);
    var locked = !!(info && !info.entry_code && info.code_locked);
    if (!unlocked && !locked) {
      if (card) { card.hidden = true; card.textContent = ''; }
      return;
    }
    if (!card) {
      card = document.createElement('section');
      card.id = BOAT_CARD_ID;
      card.setAttribute('role', 'status');
      card.setAttribute('aria-live', 'polite');
      var host = boatCardHost();
      host.parent.insertBefore(card, host.before);
    }
    var t = boatCardStrings();
    card.textContent = '';
    card.className = 'hs-boat-card' + (locked ? ' hs-boat-card-locked' : '');
    if (unlocked) {
      if (info.houseboat) {
        var bn = document.createElement('p');
        bn.className = 'hs-boat-card-boat';
        boatCardFill(bn, t.boat, '{name}', info.houseboat, 'hs-boat-card-name');
        card.appendChild(bn);
      }
      var cp = document.createElement('p');
      cp.className = 'hs-boat-card-codewrap';
      boatCardFill(cp, t.code, '{code}', info.entry_code, 'hs-boat-card-code');
      card.appendChild(cp);
      var dp = document.createElement('p');
      dp.className = 'hs-boat-card-diff';
      dp.textContent = t.diff;
      card.appendChild(dp);
    } else {
      if (info.houseboat) {
        var lb = document.createElement('p');
        lb.className = 'hs-boat-card-boat';
        boatCardFill(lb, t.boat, '{name}', info.houseboat, 'hs-boat-card-name');
        card.appendChild(lb);
      }
      var lp = document.createElement('p');
      lp.className = 'hs-boat-card-lock';
      lp.textContent = t.locked;
      card.appendChild(lp);
    }
    card.hidden = false;
  }

  function refreshBoatCard() {
    try {
      if (boatCardSkipPage() || typeof fetch !== 'function') return;
      var kind = '', value = '';
      if (currentR && !rBad) { kind = 'r'; value = currentR; }
      else if (!currentR && isValidR4(currentR4) && !r4Bad) { kind = '4'; value = currentR4; }
      if (!kind) { ++boatCardSeq; renderBoatCard(null); return; }
      var my = ++boatCardSeq;
      fetchStayInfo(kind, value).then(function (info) {
        if (my !== boatCardSeq) return;
        // The stored code changed meanwhile (e.g. cleared with Refresh): re-check.
        var nowKind = (currentR && !rBad) ? 'r' : ((!currentR && isValidR4(currentR4) && !r4Bad) ? '4' : '');
        var nowVal = nowKind === 'r' ? currentR : (nowKind === '4' ? currentR4 : '');
        if (nowKind !== kind || nowVal !== value) { refreshBoatCard(); return; }
        renderBoatCard(info);
      }).catch(function () {});
    } catch (e) {}
  }

  function init() {
    var r = guestId();
    if (r) {
      try { document.documentElement.setAttribute('data-hs-r', r); } catch (e) {}
    }
    keepROnLinks(r);
    watchLinks(r);
    bindRootLangSwitch(r);
    bindParkingThumbs();
    flushQueue();
    if (!initWelcome()) initChecklist(currentR);
    initGate();
    refreshBoatCard();
    // Root chooser / embed: re-label the card when the language is switched in place.
    try {
      ['hs-need-lang', 'hs-gate-lang'].forEach(function (id) {
        var sel = document.getElementById(id);
        if (sel) sel.addEventListener('change', function () { setTimeout(function () { try { if (boatCardInfo) renderBoatCard(boatCardInfo); } catch (e) {} }, 0); });
      });
    } catch (e) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
