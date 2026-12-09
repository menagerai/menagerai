/* Progressive enhancement only. Native form POST/redirect remains the fallback. */
(function () {
  'use strict';
  function routeKind(path) {
    if (path === '/admin/users/import') return 'import';
    if (path === '/admin/app-groups/reorder') return 'reorder';
    if (/^\/admin\/app-groups\/[^/]+\/move$/.test(path)) return 'move';
    if (/^\/admin\/users\/[^/]+\/(profile|roles)$/.test(path) || /^\/admin\/(apps|app-groups)\/[^/]+$/.test(path)) return 'save';
    return null;
  }
  if (typeof module !== 'undefined') module.exports = { routeKind: routeKind };
  if (typeof document === 'undefined' || !window.fetch || !window.AbortController) return;
  var pending = new WeakSet(), controllers = new Set(), leaving = false;
  window.addEventListener('pagehide', function () { leaving = true; controllers.forEach(function (c) { c.abort(); }); });
  window.addEventListener('pageshow', function () { leaving = false; });
  async function json(url, options) {
    var controller = new AbortController();
    controllers.add(controller);
    var timer = setTimeout(function () { controller.abort(); }, 40000);
    try {
      var response = await fetch(url, Object.assign({ credentials: 'same-origin', signal: controller.signal, redirect: 'error' }, options));
      var result = await response.json();
      if (!response.ok || result.ok === false) throw new Error(result.message || 'Request failed (' + response.status + ')');
      return result;
    } finally { clearTimeout(timer); controllers.delete(controller); }
  }
  function notice(form, message, bad) {
    var node = form.querySelector('[data-save-status]');
    if (!node) { node = document.createElement('div'); node.setAttribute('data-save-status', ''); node.setAttribute('role', 'status'); node.setAttribute('aria-live', 'polite'); form.appendChild(node); }
    node.textContent = message;
    node.className = bad ? 'danger' : 'muted';
    return node;
  }
  function refreshGroupEdges() {
    var items = Array.from(document.querySelectorAll('#groupList > li'));
    items.forEach(function (li, i) {
      li.querySelectorAll('form[action$="/move"]').forEach(function (form) {
        var dir = form.querySelector('[name=dir]').value;
        form.querySelector('button').disabled = dir === 'up' ? i === 0 : i === items.length - 1;
      });
    });
  }
  async function poll(form, id) {
    var url = '/admin/import-jobs/' + encodeURIComponent(id), stop = Date.now() + 360000;
    while (!leaving && Date.now() < stop) {
      var job = await json(url, { headers: { Accept: 'application/json' } });
      var node = notice(form, 'Import: ' + job.processed + ' / ' + job.total + ' — ' + job.status, job.status === 'needs_review');
      if (job.status === 'succeeded') { node.textContent += '\n' + JSON.stringify(job.result); return; }
      if (job.status === 'needs_review') { node.textContent += '\n' + job.error; return; }
      if (job.status === 'paused') {
        var resume = document.createElement('button'); resume.type = 'button'; resume.textContent = 'Resume from checkpoint';
        resume.addEventListener('click', async function () {
          resume.disabled = true;
          try { await json(url + '/resume', { method: 'POST', headers: { 'X-Menagerai-Enhance': '1', Accept: 'application/json' } }); await poll(form, id); }
          catch (error) { notice(form, error.message + ' — job ' + id, true); }
        });
        node.appendChild(resume); return;
      }
      await new Promise(function (resolve) { setTimeout(resolve, 1500); });
    }
    if (!leaving) notice(form, 'Import is still running. Check job ' + id + ' before starting another import.', true);
  }
  document.addEventListener('submit', async function (event) {
    var form = event.target;
    if (event.defaultPrevented || !form || form.tagName !== 'FORM' || form.method.toLowerCase() !== 'post' || form.hasAttribute('data-confirm')) return;
    var url = new URL(form.action, location.href), kind = url.origin === location.origin && routeKind(url.pathname);
    if (!kind) return;
    event.preventDefault();
    if (pending.has(form)) return;
    pending.add(form);
    var body = new FormData(form), buttons = Array.from(form.querySelectorAll('button')).map(function (button) { return [button, button.disabled]; });
    buttons.forEach(function (entry) { entry[0].disabled = true; });
    form.setAttribute('aria-busy', 'true');
    notice(form, 'Saving…', false);
    try {
      var headers = { 'X-Menagerai-Enhance': '1', Accept: 'application/json' };
      if (kind === 'import') {
        // Retained on the form: an unknown response never becomes a new import.
        if (!form.dataset.importKey) form.dataset.importKey = window.crypto.randomUUID();
        headers['Idempotency-Key'] = form.dataset.importKey;
      } else body = new URLSearchParams(body);
      var result = await json(url.href, { method: 'POST', body: body, headers: headers });
      if (kind === 'import') {
        notice(form, 'Import queued — job ' + result.id, false);
        await poll(form, result.id);
      } else {
        notice(form, result.message || 'Saved', result.level === 'warning');
        if (kind === 'move') {
          var row = form.closest('li'), dir = form.querySelector('[name=dir]').value;
          var neighbor = dir === 'up' ? row.previousElementSibling : row.nextElementSibling;
          if (neighbor) { if (dir === 'up') row.parentNode.insertBefore(row, neighbor); else row.parentNode.insertBefore(neighbor, row); }
        }
        if (kind === 'move' || kind === 'reorder') refreshGroupEdges();
      }
    } catch (error) {
      // Never automatically replay a mutation after a timeout/unknown response.
      if (!leaving) notice(form, error.message + ' — check the saved state before retrying.', true);
    } finally {
      pending.delete(form); form.removeAttribute('aria-busy');
      buttons.forEach(function (entry) { entry[0].disabled = entry[1]; });
      if (kind === 'move' || kind === 'reorder') refreshGroupEdges();
    }
  }, true);
})();
