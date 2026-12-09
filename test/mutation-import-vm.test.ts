import { ObjectId } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openSqlite } from '../src/store/sqlite';
import type { StoreBackend } from '../src/store/types';
import { clientHarness, Element, response } from './mutation-vm';
const state = vi.hoisted(() => ({ col: {} as any }));
vi.mock('../src/db', () => ({ get col() { return state.col; } }));
vi.mock('../src/services/users', () => ({ importRoster: async (rows: any[]) => ({ counts: { total: rows.length, created: rows.length }, problems: [], role: null }) }));
import { createImportJob, getImportJob } from '../src/services/import-jobs';
let backend: StoreBackend;
const actor = new ObjectId().toHexString();
beforeEach(async () => { backend = openSqlite(':memory:'); state.col = backend.col; await state.col.importJobs.createIndex({ key: 1 }, { unique: true }); await state.col.users.insertOne({ _id: new ObjectId(actor), email: 'admin@test.dev', status: 'active', roles: ['system_admin'] }); });
afterEach(async () => { await new Promise(r => setTimeout(r, 10)); await backend.close(); });

describe('actual import client + real job service, synthetic DOM (not browser QA)', () => {
  it('keeps unknown-response identity but rotates for an explicit new CSV/options after confirmed success', async () => {
    const keys: string[] = []; const ids: string[] = []; let loseAcknowledgement = true;
    const h = clientHarness(async (url: string, options: any) => {
      if (options.method === 'POST') {
        keys.push(options.headers['Idempotency-Key']);
        const body = new URLSearchParams(options.body);
        const job = await createImportJob([{ email: body.get('csv')!, name: '' }], { role: body.get('role')! }, actor, keys.at(-1));
        ids.push(job.id);
        if (loseAcknowledgement) { loseAcknowledgement = false; throw new Error('response lost'); }
        return response(job);
      }
      const id = url.split('/').pop()!;
      for (let i = 0; i < 100; i++) { const job = await getImportJob(id); if (job.status === 'succeeded') return response(job); await new Promise(r => setTimeout(r, 1)); }
      throw new Error('job did not settle');
    });
    h.form.action = 'http://local/admin/users/import'; h.form.hidden = false;
    const csv = h.form.appendChild(new Element('input')); csv.name = 'csv'; csv.value = 'one@test.dev';
    const role = h.form.appendChild(new Element('input')); role.name = 'role'; role.value = 'first';
    await h.submit().done;
    expect(h.form.dataset.importKey).toBe(keys[0]);
    expect(ids).toHaveLength(1);
    await h.submit().done; // explicit reconciliation of the same operation, not an automatic replay
    expect(keys[1]).toBe(keys[0]); expect(ids[1]).toBe(ids[0]);
    csv.value = 'two@test.dev'; role.value = 'second';
    await h.submit().done;
    expect(keys[2]).not.toBe(keys[0]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(h.status()?.textContent).toContain('succeeded');
  });
});
