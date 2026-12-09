import { describe, expect, it } from 'vitest';
import { clientHarness, deferred, Element, response, tick } from './mutation-vm';

describe('actual mutation client in synthetic Node VM (not browser QA)', () => {
  it('coalesces a second drag only after confirmed success, and reports outside the hidden form', async () => {
    const first = deferred(); const calls: string[][] = []; let stored: string[] = [];
    const h = clientHarness(async (_url: string, options: any) => { const keys = options.body.getAll('keys'); calls.push(keys); if (calls.length === 1) await first.promise; stored = keys; return response({ ok: true, message: 'Saved' }); });
    const saving = h.drag(['b', 'a']); await tick();
    await h.drag(['a', 'b']);
    expect(calls).toEqual([['b', 'a']]);
    first.resolve(null); await saving;
    expect(calls).toEqual([['b', 'a'], ['a', 'b']]);
    expect(stored).toEqual(h.list.children.map(r => r.dataset.key));
    expect(h.status()?.parentNode).toBe(h.body);
    expect(h.status()?.textContent).toBe('Saved');
  });
  it('does not replay an uncertain reorder, discards queued drags and reconciles from a read', async () => {
    const first = deferred(); const calls: string[] = [];
    const h = clientHarness(async (url: string, options: any) => { calls.push(options.method || 'GET'); if (options.method === 'POST') { await first.promise; throw new Error('lost acknowledgement'); } expect(url).toBe('/admin/app-groups/order'); return response({ keys: ['b', 'a'] }); });
    const saving = h.drag(['b', 'a']); await tick();
    await h.drag(['a', 'b']); first.resolve(null); await saving;
    expect(calls).toEqual(['POST', 'GET']);
    expect(h.list.children.map(r => r.dataset.key)).toEqual(['b', 'a']);
    expect(h.form.querySelectorAll('input[name="keys"]').map(e => e.value)).toEqual(['b', 'a']);
    expect(h.status()?.parentNode).toBe(h.body);
    expect(h.status()?.textContent).toContain('saved order refreshed');
  });
  it('does not falsely claim a lost-acknowledgement order was not saved when the read confirms it', async () => {
    const h = clientHarness(async (_url: string, options: any) => { if (options.method === 'POST') throw new Error('ack lost'); return response({ keys: ['b', 'a'] }); });
    await h.drag(['b', 'a']);
    expect(h.status()?.textContent).not.toContain('not saved');
    expect(h.status()?.textContent).toContain('uncertain');
    expect(h.list.children.map(r => r.dataset.key)).toEqual(['b', 'a']);
  });
  it('coalesces several pending explicit drags to the latest order', async () => {
    const first = deferred(); const calls: string[][] = [];
    const h = clientHarness(async (_url: string, options: any) => { calls.push(options.body.getAll('keys')); if (calls.length === 1) await first.promise; return response({ ok: true }); });
    const saving = h.drag(['b', 'a', 'c']); await tick();
    await h.drag(['a', 'b', 'c']); await h.drag(['c', 'b', 'a']);
    first.resolve(null); await saving;
    expect(calls).toEqual([['b', 'a', 'c'], ['c', 'b', 'a']]);
  });
  it('does not replay on failed reconciliation and keeps an explicit visible unsaved warning', async () => {
    const first = deferred(); const calls: string[] = [];
    const h = clientHarness(async (_url: string, options: any) => { calls.push(options.method || 'GET'); if (options.method === 'POST') await first.promise; throw new Error('offline'); });
    const saving = h.drag(['b', 'a']); await tick(); await h.drag(['a', 'b']); first.resolve(null); await saving;
    expect(calls).toEqual(['POST', 'GET']); expect(h.status()?.parentNode).toBe(h.body);
    expect(h.status()?.textContent).toContain('unsaved / uncertain');
  });
  it.each(['paused', 'needs_review', 'unknown poll'])('retains import identity after %s and never resumes/reposts automatically', async status => {
    const calls: string[] = [];
    const h = clientHarness(async (_url: string, options: any) => { calls.push(options.method || 'GET'); if (options.method === 'POST') return response({ id: 'job1' }); if (status === 'unknown poll') throw new Error('poll response lost'); return response({ status, processed: 0, total: 1, error: 'reconcile' }); });
    h.form.action = 'http://local/admin/users/import'; h.form.hidden = false;
    await h.submit().done;
    expect(calls).toEqual(['POST', 'GET']); expect(h.form.dataset.importKey).toBe('key-1');
    if (status === 'paused') expect(h.status()?.querySelector('button')?.textContent).toBe('Resume from checkpoint');
    if (status === 'needs_review') expect(h.status()?.querySelector('button')).toBeNull();
  });
  it('keeps the import identity while active and ignores duplicate submits', async () => {
    const gate = deferred(); const keys: string[] = [];
    const h = clientHarness(async (_url: string, options: any) => { if (options.method === 'POST') { keys.push(options.headers['Idempotency-Key']); await gate.promise; return response({ id: 'job1' }); } return response({ status: 'needs_review', processed: 0, total: 1, error: 'reconcile' }); });
    h.form.action = 'http://local/admin/users/import'; h.form.hidden = false;
    const input = h.form.appendChild(new Element('input')); input.name = 'csv'; input.value = 'first';
    const saving = h.submit().done; await tick(); input.value = 'second'; await h.submit().done;
    expect(keys).toEqual(['key-1']); expect(h.form.dataset.importKey).toBe('key-1');
    gate.resolve(null); await saving; expect(keys).toEqual(['key-1']);
  });
});
