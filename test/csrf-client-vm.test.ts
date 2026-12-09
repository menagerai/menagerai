// Synthetic Node VM of the shipped client; NOT browser/visual verification.
import { describe, expect, it } from 'vitest';
import { clientHarness, Element, response } from './mutation-vm';
const token = 'a'.repeat(64);
function withToken(h: ReturnType<typeof clientHarness>) {
  const query = h.document.querySelectorAll.bind(h.document);
  const meta = new Element('meta'); meta.setAttribute('content', token);
  h.document.querySelectorAll = (s: string) => s === 'meta[name="csrf-token"]' ? [meta] : query(s);
  return h;
}
describe('CSRF transport in shipped enhanced client (Node VM)', () => {
  it('includes the rendered token on enhanced form POST', async () => {
    const calls: any[] = [];
    const h = withToken(clientHarness(async (url: string, options: any) => { calls.push({ url, options }); return response({ ok: true }); }));
    h.order(['a', 'b']); await h.submit().done;
    expect(calls[0].options.headers['X-CSRF-Token']).toBe(token);
  });
  it('includes the token on resume POST after polling a paused import', async () => {
    const calls: any[] = [];
    const h = withToken(clientHarness(async (url: string, options: any) => {
      calls.push({ url, options });
      if (url.endsWith('/resume')) return response({ id: 'job', status: 'queued' });
      if (options.method === 'POST') return response({ id: 'job' });
      return response({ id: 'job', status: calls.some(c => c.url.endsWith('/resume')) ? 'succeeded' : 'paused', processed: 0, total: 1 });
    }));
    h.form.action = 'http://local/admin/users/import'; h.form.hidden = false;
    await h.submit().done;
    const resume = h.status()!.querySelector('button')!;
    await resume.listeners.click();
    expect(calls.find(c => c.url.endsWith('/resume')).options.headers['X-CSRF-Token']).toBe(token);
  });
  it('preserves the native hidden token when actual Sortable callback rebuilds order', async () => {
    const h = withToken(clientHarness(async () => response({ ok: true })));
    h.order(['a', 'b']);
    const hidden = h.form.appendChild(new Element('input')); hidden.name = '_csrf'; hidden.value = token;
    let done: Promise<unknown> | undefined;
    (h.form as any).requestSubmit = () => { done = h.submit().done; };
    (h.context as any).dragEnd.call({ toArray: () => ['b', 'a'] }, { oldIndex: 0, newIndex: 1 });
    expect(h.form.children.find(e => e.name === '_csrf')?.value).toBe(token);
    await done;
  });
});
