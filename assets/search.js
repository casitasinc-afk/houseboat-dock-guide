/* Houseboat Dock guide: client-side full-text search (no dependencies).
   Index: assets/search/<lang>.json = [{u:"path/", t:"title", x:"body text"}, ...] */
(function () {
  'use strict';
  var MARKS = /[\u0300-\u036f\u0591-\u05c7\u064b-\u065f\u0670]/g;
  function normChar(ch) { return ch.toLowerCase().normalize('NFD').replace(MARKS, ''); }
  // Normalise (lowercase, NFD, strip diacritics) and keep a map normalised-index -> original-index.
  function norm(s, wantMap) {
    var out = '', map = wantMap ? [] : null, i = 0;
    for (var ch of s) {
      var n = normChar(ch);
      out += n;
      if (wantMap) for (var k = 0; k < n.length; k++) map.push(i);
      i += ch.length;
    }
    return { s: out, map: map };
  }
  function normQuery(q) { return norm(q.replace(/\s+/g, ' ').trim(), false).s; }
  function terms(nq) { return nq ? nq.split(' ').filter(Boolean) : []; }
  function longEnough(nq) {
    if (!nq) return false;
    if (nq.length >= 2) return true;
    return nq.charCodeAt(0) > 0x2e7f; // single CJK / Hangul / Thai... character is meaningful
  }
  // Find all (non-overlapping, merged) ranges of terms in text; ranges are in ORIGINAL text offsets.
  function ranges(text, ts) {
    var n = norm(text, true), hit = [];
    ts.forEach(function (t) {
      var p = 0, i;
      while ((i = n.s.indexOf(t, p)) !== -1) {
        hit.push([n.map[i], n.map[i + t.length - 1] + 1]);
        p = i + t.length;
      }
    });
    hit.sort(function (a, b) { return a[0] - b[0] || b[1] - a[1]; });
    var m = [];
    hit.forEach(function (r) {
      var l = m[m.length - 1];
      if (l && r[0] <= l[1]) { if (r[1] > l[1]) l[1] = r[1]; } else m.push([r[0], r[1]]);
    });
    return m;
  }

  function loadIndex(url, cb) {
    var x = new XMLHttpRequest();
    x.open('GET', url);
    x.onload = function () {
      var d = [];
      try { d = JSON.parse(x.responseText); } catch (e) {}
      d.forEach(function (p) { p.nt = norm(p.t, false).s; p.nx = norm(p.x, false).s; });
      cb(d);
    };
    x.onerror = function () { cb([]); };
    x.send();
  }

  function search(index, ts) {
    var res = [];
    index.forEach(function (p) {
      var score = 0, ok = true;
      ts.forEach(function (t) {
        var inT = p.nt.indexOf(t) !== -1, inX = p.nx.indexOf(t) !== -1;
        if (!inT && !inX) ok = false;
        if (inT) score += 100;
        if (inX) score += 10 + Math.min(20, p.nx.split(t).length - 1);
      });
      if (ok) res.push({ p: p, score: score });
    });
    res.sort(function (a, b) { return b.score - a.score; });
    return res;
  }

  function mark(parent, text, rs) {
    var pos = 0;
    rs.forEach(function (r) {
      if (r[0] > pos) parent.appendChild(document.createTextNode(text.slice(pos, r[0])));
      var m = document.createElement('mark');
      m.textContent = text.slice(r[0], r[1]);
      parent.appendChild(m);
      pos = r[1];
    });
    if (pos < text.length) parent.appendChild(document.createTextNode(text.slice(pos)));
  }

  function snippet(text, ts) {
    var rs = ranges(text, ts);
    if (!rs.length) return { text: text.slice(0, 140), rs: [] };
    var start = Math.max(0, rs[0][0] - 50), end = Math.min(text.length, rs[0][0] + 110);
    if (start > 0) { var sp = text.indexOf(' ', start); if (sp !== -1 && sp < rs[0][0]) start = sp + 1; }
    var t = (start > 0 ? '\u2026' : '') + text.slice(start, end) + (end < text.length ? '\u2026' : '');
    var off = (start > 0 ? 1 : 0) - start;
    var out = [];
    rs.forEach(function (r) {
      if (r[0] >= start && r[1] <= end) out.push([r[0] + off, r[1] + off]);
    });
    return { text: t, rs: out };
  }

  function init(form) {
    var input = form.querySelector('input'), list = form.querySelector('.hs-results');
    var base = form.getAttribute('data-base'), none = form.getAttribute('data-none');
    var index = null, loading = false, pending = null, cur = -1, items = [], lastQ = '';
    function ensure(cb) {
      if (index) return cb();
      pending = cb;
      if (loading) return;
      loading = true;
      loadIndex(form.getAttribute('data-index'), function (d) {
        index = d; loading = false;
        var f = pending; pending = null; if (f) f();
      });
    }
    function close() { list.hidden = true; input.setAttribute('aria-expanded', 'false'); cur = -1; }
    function setCur(i) {
      if (!items.length) return;
      cur = (i + items.length) % items.length;
      items.forEach(function (li, k) {
        var on = k === cur;
        li.classList.toggle('on', on);
        li.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      items[cur].scrollIntoView({ block: 'nearest' });
    }
    function render() {
      var q = input.value, nq = normQuery(q);
      lastQ = q;
      list.textContent = ''; items = []; cur = -1;
      if (!longEnough(nq)) { close(); return; }
      ensure(function () {
        if (input.value !== q) return;
        var ts = terms(nq), res = search(index, ts);
        list.textContent = '';
        if (!res.length) {
          var li = document.createElement('li');
          li.className = 'hs-none'; li.textContent = none;
          list.appendChild(li);
        }
        res.slice(0, 12).forEach(function (r) {
          var li = document.createElement('li'), a = document.createElement('a');
          li.setAttribute('role', 'option');
          a.href = base + r.p.u + '#hs=' + encodeURIComponent(q.trim());
          var h = document.createElement('span'); h.className = 'hs-t';
          mark(h, r.p.t, ranges(r.p.t, ts));
          var s = snippet(r.p.x, ts), d = document.createElement('span'); d.className = 'hs-s';
          mark(d, s.text, s.rs);
          a.appendChild(h); a.appendChild(d); li.appendChild(a); list.appendChild(li);
          items.push(li);
        });
        list.hidden = false; input.setAttribute('aria-expanded', 'true');
        if (items.length) setCur(0);
      });
    }
    input.addEventListener('input', render);
    input.addEventListener('focus', function () { ensure(function () {}); if (input.value && list.childNodes.length) list.hidden = false; });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { if (list.hidden) { input.value = ''; input.blur(); } else close(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); if (list.hidden) render(); else setCur(cur + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setCur(cur - 1); }
      else if (e.key === 'Enter') {
        e.preventDefault();
        var go = function () { var a = items[cur < 0 ? 0 : cur]; if (a) location.href = a.querySelector('a').href; };
        if (input.value !== lastQ || (!items.length && input.value)) { render(); setTimeout(go, 0); } else go();
      }
    });
    form.addEventListener('submit', function (e) { e.preventDefault(); });
    document.addEventListener('click', function (e) { if (!form.contains(e.target)) close(); });
    list.addEventListener('mousemove', function (e) {
      var li = e.target.closest ? e.target.closest('li') : null, i = items.indexOf(li);
      if (i >= 0 && i !== cur) setCur(i);
    });
    // Arrived from a result: prefill the box and highlight the matches in the page.
    var m = /[#&]hs=([^&]*)/.exec(location.hash);
    if (m) {
      var q = ''; try { q = decodeURIComponent(m[1]); } catch (e) { q = m[1]; }
      input.value = q;
      highlight(q);
    }
  }

  function highlight(q) {
    var ts = terms(normQuery(q));
    if (!ts.length) return;
    var root = document.querySelector('main');
    if (!root) return;
    var w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        var p = n.parentNode.nodeName;
        return (p === 'SCRIPT' || p === 'STYLE' || p === 'MARK' || !n.nodeValue.trim()) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      }
    });
    var nodes = [], n;
    while ((n = w.nextNode())) nodes.push(n);
    var first = null;
    nodes.forEach(function (node) {
      var rs = ranges(node.nodeValue, ts);
      if (!rs.length) return;
      var frag = document.createDocumentFragment(), text = node.nodeValue, pos = 0;
      rs.forEach(function (r) {
        if (r[0] > pos) frag.appendChild(document.createTextNode(text.slice(pos, r[0])));
        var mk = document.createElement('mark');
        mk.className = 'hs-hit'; mk.textContent = text.slice(r[0], r[1]);
        frag.appendChild(mk); if (!first) first = mk;
        pos = r[1];
      });
      if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
      node.parentNode.replaceChild(frag, node);
    });
    if (first) {
      // open a collapsed nav/details ancestor if any, then scroll the first hit into view
      setTimeout(function () { first.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, 150);
    }
  }

  var forms = document.querySelectorAll('form.hs-search');
  for (var i = 0; i < forms.length; i++) init(forms[i]);
})();
