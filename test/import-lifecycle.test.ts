import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ObjectId } from 'mongodb';
import { openSqlite } from '../src/store/sqlite';
import type { StoreBackend } from '../src/store/types';
const h = vi.hoisted(() => ({ col: {} as any, run: vi.fn() }));
vi.mock('../src/db', () => ({ get col() { return h.col; } }));
vi.mock('../src/services/users', () => ({ importRoster: h.run }));
import { createImportJob, getImportJob, startImportWorker } from '../src/services/import-jobs';
let backend: StoreBackend;
const actor = new ObjectId().toHexString();
beforeEach(async () => {
  backend = openSqlite(':memory:'); h.col = backend.col; h.run.mockReset();
  await h.col.users.insertOne({ _id: new ObjectId(actor), email: 'admin@example.test', status: 'active', roles: ['system_admin'] });
});
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await backend.close(); });
it('stop fences a pending queue lookup and awaits it before returning', async () => {
  vi.useFakeTimers();
  let release!: (jobs: any[]) => void;
  const lookup = new Promise<any[]>((r) => { release = r; });
  vi.spyOn(h.col.importJobs, 'find').mockReturnValue({ sort: () => ({ limit: () => ({ toArray: () => lookup }) }) });
  const claim = vi.spyOn(h.col.importJobs, 'updateOne');
  const stop = startImportWorker();
  await vi.advanceTimersByTimeAsync(5000);
  let stopped = false;
  const draining = stop().then(() => { stopped = true; });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(stopped).toBe(false);
  release([{ _id: new ObjectId() }]);
  await draining;
  expect(claim).not.toHaveBeenCalled();
  expect(h.run).not.toHaveBeenCalled();
  // Request-triggered kick must also be fenced, not just the polling callback.
  const job = await createImportJob([{ email: 'late@example.test', name: '' }], {}, actor);
  expect((await getImportJob(job.id)).status).toBe('queued');
  expect(h.run).not.toHaveBeenCalled();
});
it('stop drains an active chunk but pauses before starting another chunk', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  h.run.mockImplementation(async (rows) => {
    await gate;
    return { counts: { total: rows.length, created: rows.length }, problems: [], role: null };
  });
  const stop = startImportWorker();
  const job = await createImportJob(Array.from({ length: 30 }, (_, i) => ({ email: `u${i}@example.test`, name: '' })), {}, actor);
  await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
  let stopped = false;
  const draining = stop().then(() => { stopped = true; });
  await Promise.resolve();
  expect(stopped).toBe(false);
  release(); await draining;
  const done = await getImportJob(job.id);
  expect(done.status).toBe('paused');
  expect(done.processed).toBe(25);
  expect(h.run).toHaveBeenCalledTimes(1);
});
