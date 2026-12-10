// Live pages: while the page is in front, ask every 4s (10s after 2 quiet minutes) if anything changed; if so, swap in the fresh parts.
// Chat boxes send in place: the bubble shows at once, the server texts the other person in the background (Heif 12/10)
(function () {
  var me = document.currentScript, url = me && me.dataset.ver; if (!url) return;
  var sels = (me.dataset.swap || '.rcard,.msgs,.chatbar').split(',');
  var v = null, busy = false, quietSince = Date.now(), last = 0;
  function nearBottom() { return window.innerHeight + window.scrollY >= document.body.scrollHeight - 160; }
  function interacting() {
    if (document.querySelector('dialog[open]')) return true;
    return sels.some(function (s) { var b = document.querySelector(s); return b && !b.matches('.msgs') && (b.querySelector('details[open]') || b.contains(document.activeElement)); });
  }
  function swap(html) {
    var d = new DOMParser().parseFromString(html, 'text/html'), stay = nearBottom();
    sels.forEach(function (s) { var a = document.querySelector(s), b = d.querySelector(s); if (a && b) a.innerHTML = b.innerHTML; });
    var dock = document.querySelector('.rdock'), nd = d.querySelector('.rdock');
    if (dock && nd) { [].slice.call(dock.children).forEach(function (el) { if (!el.classList.contains('compose')) el.remove(); }); var form = dock.querySelector('.compose'); [].slice.call(nd.children).forEach(function (el) { if (!el.classList.contains('compose')) dock.insertBefore(el, form); }); }
    sels.concat(['.rdock']).forEach(function (sel) { var box = document.querySelector(sel); if (box) [].slice.call(box.querySelectorAll('script')).forEach(function (o) { var n = document.createElement('script'); if (o.src) n.src = o.src; else n.textContent = o.textContent; o.replaceWith(n); }); });
    if (window.lendoTrim) window.lendoTrim();
    if (stay) window.scrollTo(0, document.body.scrollHeight);
  }
  var again = false;
  function tick(force) {
    if (busy) { if (force) again = true; return; }
    if (document.visibilityState !== 'visible') return; busy = true; last = Date.now();
    fetch(url, { credentials: 'same-origin', cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      if (!j) return;
      if (v === null && !force) { v = j.v; return; }
      if (j.v === v || interacting()) return;
      quietSince = Date.now();
      return fetch(location.pathname + location.search, { credentials: 'same-origin', cache: 'no-store' }).then(function (r) { return r.text(); }).then(function (h) { swap(h); v = j.v; });
    }).catch(function () {}).then(function () { busy = false; if (again) { again = false; tick(true); } });
  }
  tick();
  setInterval(function () { if (Date.now() - last >= (Date.now() - quietSince > 120000 ? 10000 : 4000) - 50) tick(); }, 1000);
  function wake() { if (document.visibilityState === 'visible') { quietSince = Date.now(); tick(); } }
  document.addEventListener('visibilitychange', wake); window.addEventListener('focus', wake);
  // send in place
  document.addEventListener('submit', function (e) {
    var f = e.target; if (!f.classList || !f.classList.contains('compose')) return;
    var inp = f.querySelector('input[name=body]'), text = inp && inp.value.trim(); if (!text) return;
    e.preventDefault();
    var box = document.querySelector('.msgs'), end = box && box.querySelector('#end');
    var m = document.createElement('div'); m.className = 'msg me sending';
    var b = document.createElement('div'); b.className = 'bub'; b.textContent = text;
    var t = document.createElement('div'); t.className = 'meta'; t.textContent = 'Sending…';
    m.appendChild(b); m.appendChild(t);
    if (box) { end ? box.insertBefore(m, end) : box.appendChild(m); var hint = box.querySelector(':scope > .hint'); if (hint) hint.remove(); }
    inp.value = ''; window.scrollTo(0, document.body.scrollHeight);
    var fd = new FormData(f); fd.set('body', text);
    fetch(f.action, { method: 'POST', body: fd, credentials: 'same-origin', headers: { 'x-lendo-js': '1' } })
      .then(function (r) { if (!r.ok) throw 0; t.textContent = 'You · now'; m.classList.remove('sending'); quietSince = Date.now(); tick(true); })
      .catch(function () { m.classList.add('unsent'); t.textContent = 'Not sent · tap to try again'; m.onclick = function () { m.remove(); inp.value = text; f.requestSubmit ? f.requestSubmit() : f.submit(); }; });
  });
})();
