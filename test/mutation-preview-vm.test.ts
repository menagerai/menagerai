import ejs from 'ejs';
import { describe, expect, it } from 'vitest';
import { clientHarness, deferred, Element, response, tick } from './mutation-vm';
const metadata = { url: '/admin/apps/crm/access-preview', target: 'appAccessPreview' };
const htmlResponse = (html: string, overrides = {}) => ({ ok: true, status: 200, redirected: false, headers: { get: (key: string) => key === 'Content-Type' ? 'text/html; charset=utf-8' : key === 'X-Menagerai-Fragment' ? 'access-preview' : null }, text: async () => html, ...overrides });
const fragment = '<section id="appAccessPreview" data-access-preview="app"><table>new policy</table></section>';
function oldPreview(h: ReturnType<typeof clientHarness>, kind = 'app') { const block = h.body.appendChild(new Element('section')); block.id = kind + 'AccessPreview'; block.setAttribute('data-access-preview', kind); block.appendChild(new Element('table')).textContent = 'OLD access'; return block; }

describe('dependent access refresh: actual client, synthetic Node VM (not browser QA)', () => {
  it.each(['user', 'app'])('replaces only the %s preview with a server-rendered fragment after confirmed save', async kind => {
    const accessPreview = { url: kind === 'user' ? '/admin/users/abc/access-preview' : metadata.url, target: kind + 'AccessPreview' };
    const html = await ejs.renderFile(`views/partials/${kind}-access-preview.ejs`, { access: kind === 'user' ? [{ app: 'crm', allowed: false }] : [], t: (key: string) => key });
    const calls: string[] = [];
    const h = clientHarness(async (url: string, options: any) => {
      calls.push(options.method || 'GET');
      if (options.method === 'POST') return response({ ok: true, message: 'Saved', accessPreview });
      expect(url).toBe(accessPreview.url); expect(options.redirect).toBe('error'); expect(options.credentials).toBe('same-origin'); expect(options.cache).toBe('no-store');
      return htmlResponse(html);
    });
    h.form.action = kind === 'user' ? 'http://local/admin/users/abc/roles' : 'http://local/admin/apps/crm'; h.form.hidden = false;
    const old = oldPreview(h, kind), unrelated = h.body.appendChild(new Element('div')); unrelated.id = 'activity';
    await h.submit().done;
    expect(calls).toEqual(['POST', 'GET']);
    expect(h.document.getElementById(accessPreview.target)).not.toBe(old);
    expect(h.document.getElementById(accessPreview.target)?.textContent).toContain(kind === 'user' ? '—' : 'common.noneYet');
    expect(h.document.getElementById('activity')).toBe(unrelated);
    expect(h.status()?.textContent).toBe('Saved');
  });
  it.each(['network', 'redirect', 'type', 'marker', 'full page', 'empty', 'wrong target', 'wrong kind', 'script', 'forbidden'])('marks preview stale and removes outdated table on %s failure, without replaying the save', async failure => {
    const calls: string[] = [];
    const h = clientHarness(async (_url: string, options: any) => {
      calls.push(options.method || 'GET');
      if (options.method === 'POST') return response({ ok: true, message: 'Saved', accessPreview: metadata });
      if (failure === 'network') throw new Error('offline');
      return htmlResponse(failure === 'full page' ? '<html>Login</html>' : failure === 'empty' ? '' : failure === 'wrong target' ? fragment.replace('appAccessPreview', 'other') : failure === 'wrong kind' ? fragment.replace('="app"', '="user"') : failure === 'script' ? fragment.replace('<table>', '<script></script><table>') : fragment,
        failure === 'redirect' ? { redirected: true } : failure === 'type' ? { headers: { get: () => 'application/json' } } : failure === 'marker' ? { headers: { get: (k: string) => k === 'Content-Type' ? 'text/html' : null } } : failure === 'forbidden' ? { ok: false, status: 403 } : {});
    });
    h.form.action = 'http://local/admin/apps/crm'; h.form.hidden = false; const old = oldPreview(h);
    await h.submit().done;
    expect(calls).toEqual(['POST', 'GET']);
    expect(old.getAttribute('data-stale')).toBe('true');
    expect(old.querySelector('table')).toBeNull();
    expect(old.textContent).toContain('stale');
    expect(h.status()?.textContent).toContain('Saved');
    expect(h.status()?.textContent).not.toContain('before retrying');
  });
  it('marks a confirmed policy preview stale while its refresh remains pending', async () => {
    const gate = deferred(); const h = clientHarness(async (_url: string, options: any) => options.method === 'POST' ? response({ ok: true, message: 'Saved', accessPreview: metadata }) : gate.promise);
    h.form.action = 'http://local/admin/apps/crm'; h.form.hidden = false; const old = oldPreview(h);
    const saving = h.submit().done; await tick();
    expect(old.getAttribute('data-stale')).toBe('true'); expect(old.querySelector('table')).toBeNull();
    gate.resolve(htmlResponse(fragment)); await saving;
    expect(h.document.getElementById('appAccessPreview')).not.toBe(old);
  });
  it.each(['/admin/users/u/delete', '/admin/users/u/disable', '/admin/users/u/overrides', '/admin/apps/crm/rename', '/admin/apps/crm/regenerate-secret', '/logout'])('leaves destructive/native action %s untouched', async action => {
    let fetched = false; const h = clientHarness(async () => { fetched = true; }); h.form.action = 'http://local' + action;
    const { event, done } = h.submit(); await done;
    expect(event.defaultPrevented).toBe(false); expect(fetched).toBe(false);
  });
});
