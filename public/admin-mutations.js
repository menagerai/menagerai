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
  var pending = new WeakSet(), queuedOrders = new WeakMap(), notices = new WeakMap(), controllers = new Set(), leaving = false;
  window.addEventListener('pagehide', function () { leaving = true; controllers.forEach(function (c) { c.abort(); }); });
  window.addEventListener('pageshow', function () { leaving = false; });
  async function json(url, options) {
    if (options && options.method === 'POST') {
      var meta = document.querySelectorAll('meta[name="csrf-token"]')[0];
      options.headers = Object.assign({}, options.headers, { 'X-CSRF-Token': meta ? meta.getAttribute('content') : '' });
    }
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
    var node = notices.get(form);
    if (!node) {
      node = document.createElement('div'); node.setAttribute('data-save-status', ''); node.setAttribute('role', 'status'); node.setAttribute('aria-live', 'polite');
      if (form.hidden) form.parentNode.insertBefore(node, form.nextSibling); else form.appendChild(node);
      notices.set(form, node);
    }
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
  async function reconcileOrder(form) {
    var saved = await json('/admin/app-groups/order', { cache: 'no-store', headers: { Accept: 'application/json' } });
    var rows = Array.from(document.querySelectorAll('#groupList > li'));
    if (!Array.isArray(saved.keys) || saved.keys.length !== rows.length || new Set(saved.keys).size !== rows.length || rows.some(function (row) { return saved.keys.indexOf(row.getAttribute('data-key')) === -1; })) throw new Error('Order changed; reload to reconcile');
    saved.keys.forEach(function (key) { var row = rows.find(function (r) { return r.getAttribute('data-key') === key; }); row.parentNode.appendChild(row); });
    form.querySelectorAll('input[name="keys"]').forEach(function (input) { input.parentNode.removeChild(input); });
    saved.keys.forEach(function (key) { var input = document.createElement('input'); input.type = 'hidden'; input.name = 'keys'; input.value = key; form.appendChild(input); });
  }
  async function refreshAccessPreview(meta) {
    var block = document.getElementById(meta.target);
    if (!block) return false;
    // Do not display the old table as authoritative after a confirmed policy save.
    block.setAttribute('data-stale', 'true');
    block.setAttribute('role', 'status');
    block.textContent = 'Access preview is stale — refreshing saved policy…';
    var controller = new AbortController(), timer = setTimeout(function () { controller.abort(); }, 40000);
    controllers.add(controller);
    try {
      var url = new URL(meta.url, location.href);
      var kind = meta.target === 'userAccessPreview' ? 'user' : meta.target === 'appAccessPreview' ? 'app' : null;
      if (!kind || url.origin !== location.origin || !/^\/admin\/(users|apps)\/[^/]+\/access-preview$/.test(url.pathname)) throw new Error('Invalid preview URL');
      var response = await fetch(meta.url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal, headers: { Accept: 'text/html' } });
      if (!response.ok || response.redirected || !/^text\/html\b/i.test(response.headers.get('Content-Type') || '') || response.headers.get('X-Menagerai-Fragment') !== 'access-preview') throw new Error('Preview unavailable');
      var tpl = document.createElement('template'); tpl.innerHTML = (await response.text()).trim();
      var next = tpl.content.firstElementChild;
      if (tpl.content.children.length !== 1 || !next || next.id !== meta.target || next.getAttribute('data-access-preview') !== kind || next.querySelector('script')) throw new Error('Invalid preview fragment');
      if (leaving) return false;
      block.replaceWith(next);
      return true;
    } catch (_) {
      block.textContent = 'Access preview is stale — saved policy could not be refreshed. Reload to view current access.';
      return false;
    } finally { clearTimeout(timer); controllers.delete(controller); }
  }
  async function poll(form, id) {
    var url = '/admin/import-jobs/' + encodeURIComponent(id), stop = Date.now() + 360000;
    while (!leaving && Date.now() < stop) {
      var job = await json(url, { headers: { Accept: 'application/json' } });
      var node = notice(form, 'Import: ' + job.processed + ' / ' + job.total + ' — ' + job.status, job.status === 'needs_review');
      if (job.status === 'succeeded') {
        // A confirmed completed operation is not the next explicit CSV import.
        // Unknown, paused and needs_review outcomes retain their reconciliation identity.
        delete form.dataset.importKey;
        node.textContent += '\n' + JSON.stringify(job.result); return;
      }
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
    if (pending.has(form)) {
      if (kind === 'reorder') {
        queuedOrders.set(form, new URLSearchParams(new FormData(form)));
        notice(form, 'Saving… latest order pending', false);
      }
      return;
    }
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
      var result;
      do {
        result = await json(url.href, { method: 'POST', body: body, headers: headers });
        // A later explicit drag is sent ONLY after the earlier POST is confirmed.
        body = kind === 'reorder' && queuedOrders.get(form);
        queuedOrders.delete(form);
      } while (body && !leaving);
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
        if (result.accessPreview && !await refreshAccessPreview(result.accessPreview)) {
          notice(form, (result.message || 'Saved') + ' — access preview is stale; reload to view current access.', true);
        }
      }
    } catch (error) {
      // Never automatically replay a mutation after a timeout/unknown response.
      if (!leaving && kind === 'reorder') {
        queuedOrders.delete(form);
        try { await reconcileOrder(form); notice(form, 'Order save response uncertain — saved order refreshed. Review before dragging again. ' + error.message, true); }
        catch (_) { notice(form, 'Order is unsaved / uncertain — reload to reconcile before retrying. ' + error.message, true); }
      } else if (!leaving) notice(form, error.message + ' — check the saved state before retrying.', true);
      queuedOrders.delete(form);
    } finally {
      pending.delete(form); form.removeAttribute('aria-busy');
      buttons.forEach(function (entry) { entry[0].disabled = entry[1]; });
      if (kind === 'move' || kind === 'reorder') refreshGroupEdges();
    }
  }, true);
})();
