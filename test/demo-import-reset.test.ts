import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openSqlite } from '../src/store/sqlite';
import type { StoreBackend } from '../src/store/types';
const h = vi.hoisted(() => ({ col: {} as any, create: vi.fn() }));
vi.mock('../src/db', () => ({ get col() { return h.col; } }));
vi.mock('../src/idp', () => ({ getIdentityProvider: () => ({ provisioning: { createUser: h.create } }) }));
import { performReset, stopResetTimer } from '../src/demo/reset';
import { createImportJob, getImportJob, resumeImportJob, startImportWorker } from '../src/services/import-jobs';
let backend: StoreBackend;
let stop: () => Promise<void>;
async function actor() { return String((await h.col.users.findOne({ email: 'ada@demo.menager.ai' }))._id); }
beforeEach(async () => {
  backend = openSqlite(':memory:'); h.col = backend.col;
  h.create.mockReset().mockImplementation(async ({ email }) => ({ id: `remote-${email}` }));
  stop = startImportWorker();
  await performReset();
});
afterEach(async () => { await stop(); stopResetTimer(); vi.restoreAllMocks(); await backend.close(); });
it('reset erases completed private rosters, outcomes and idempotency, and allows a later demo import', async () => {
  const rows = [{ email: 'private@example.test', name: 'Private roster name' }];
  const job = await createImportJob(rows, { autoRule: true }, await actor(), 'private-operation');
  await vi.waitFor(async () => expect((await getImportJob(job.id)).status).toBe('succeeded'));
  expect((await getImportJob(job.id)).result.outcomes).toHaveLength(1);
  await performReset();
  await expect(getImportJob(job.id)).rejects.toThrow();
  expect(await h.col.importJobs.find({}).toArray()).toEqual([]);
  expect(await h.col.users.findOne({ email: rows[0].email })).toBeNull();
  const next = await createImportJob(rows, { autoRule: true }, await actor(), 'private-operation');
  expect(next.id).not.toBe(job.id);
  await vi.waitFor(async () => expect((await getImportJob(next.id)).status).toBe('succeeded'));
});
it('reset fences and drains a real active chunk before clearing; no later chunk repopulates the demo', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  h.create.mockImplementation(async ({ email }) => { await gate; return { id: `remote-${email}` }; });
  const job = await createImportJob(Array.from({ length: 30 }, (_, i) => ({ email: `private${i}@example.test`, name: 'Private' })), { autoRule: true }, await actor());
  await vi.waitFor(() => expect(h.create).toHaveBeenCalledTimes(4));
  const clear = vi.spyOn(h.col.users, 'deleteMany');
  let settled = false;
  const reset = performReset().then(() => { settled = true; });
  try {
    await new Promise<void>((r) => setImmediate(r));
    expect(settled).toBe(false);
    expect(clear).not.toHaveBeenCalled();
    expect((await getImportJob(job.id)).status).toBe('running');
  } finally { release(); await reset; }
  expect(h.create).toHaveBeenCalledTimes(25); // drain admitted chunk, never admit chunk two
  await expect(getImportJob(job.id)).rejects.toThrow();
  expect(await h.col.importJobs.find({}).toArray()).toEqual([]);
  expect((await h.col.users.find({}).toArray()).map((u: any) => u.email).sort()).toEqual(['ada', 'bo', 'cam', 'dee'].map((p) => `${p}@demo.menager.ai`));
  await new Promise<void>((r) => setImmediate(r));
  expect(await h.col.users.findOne({ email: 'private0@example.test' })).toBeNull();
});
it('rejects new private job submissions while the demo is being cleared', async () => {
  const admin = await actor();
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const clearing = new Promise<void>((r) => { entered = r; });
  const clear = h.col.users.deleteMany.bind(h.col.users);
  vi.spyOn(h.col.users, 'deleteMany').mockImplementation(async (filter: any) => { entered(); await gate; return clear(filter); });
  const reset = performReset();
  await clearing;
  try {
    await expect(createImportJob([{ email: 'during@example.test', name: 'Private' }], { autoRule: true }, admin)).rejects.toMatchObject({ status: 503 });
    expect(await h.col.importJobs.find({}).toArray()).toEqual([]);
  } finally { release(); await reset; }
});
it('drains already admitted job submissions before clearing their private payloads', async () => {
  const admin = await actor();
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const inserting = new Promise<void>((r) => { entered = r; });
  const insert = h.col.importJobs.insertOne.bind(h.col.importJobs);
  vi.spyOn(h.col.importJobs, 'insertOne').mockImplementation(async (doc: any) => { entered(); await gate; return insert(doc); });
  const submission = createImportJob([{ email: 'pending@example.test', name: 'Private' }], { autoRule: true }, admin);
  await inserting;
  const clear = vi.spyOn(h.col.users, 'deleteMany');
  const reset = performReset();
  try {
    await new Promise<void>((r) => setImmediate(r));
    expect(clear).not.toHaveBeenCalled();
  } finally { release(); await submission; await reset; }
  expect(await h.col.importJobs.find({}).toArray()).toEqual([]);
  expect(h.create).not.toHaveBeenCalled();
});
it('rejects resuming a paused job during reset instead of admitting a new writer', async () => {
  const admin = await actor();
  await stop();
  const job = await createImportJob([{ email: 'paused@example.test', name: 'Private' }], { autoRule: true }, admin);
  const { ObjectId } = await import('mongodb');
  await h.col.importJobs.updateOne({ _id: new ObjectId(job.id) }, { $set: { status: 'paused' } });
  stop = startImportWorker();
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const clearing = new Promise<void>((r) => { entered = r; });
  const clear = h.col.users.deleteMany.bind(h.col.users);
  vi.spyOn(h.col.users, 'deleteMany').mockImplementation(async (filter: any) => { entered(); await gate; return clear(filter); });
  const reset = performReset();
  await clearing;
  try { await expect(resumeImportJob(job.id, admin)).rejects.toMatchObject({ status: 503 }); }
  finally { release(); await reset; }
  expect(h.create).not.toHaveBeenCalled();
});
it('drains pending queue lookups before wiping, without starting stale queued work', async () => {
  await stop();
  const job = await createImportJob([{ email: 'queued@example.test', name: 'Private' }], { autoRule: true }, await actor());
  const snapshot = await h.col.importJobs.find({ status: 'queued' }).toArray();
  let release!: (jobs: any[]) => void;
  const gate = new Promise<any[]>((r) => { release = r; });
  vi.spyOn(h.col.importJobs, 'find').mockReturnValueOnce({ sort: () => ({ limit: () => ({ toArray: () => gate }) }) });
  const clear = vi.spyOn(h.col.users, 'deleteMany');
  const claim = vi.spyOn(h.col.importJobs, 'updateOne');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  stop = startImportWorker();
  await vi.advanceTimersByTimeAsync(5000);
  const reset = performReset();
  try {
    await new Promise<void>((r) => setImmediate(r));
    expect(clear).not.toHaveBeenCalled();
  } finally { release(snapshot); await reset; vi.useRealTimers(); }
  expect(claim).not.toHaveBeenCalled();
  await expect(getImportJob(job.id)).rejects.toThrow();
  expect(h.create).not.toHaveBeenCalled();
});
it('reset completion cannot reopen admission after shutdown, and reset creates no worker timers', async () => {
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const clearing = new Promise<void>((r) => { entered = r; });
  const clear = h.col.users.deleteMany.bind(h.col.users);
  vi.spyOn(h.col.users, 'deleteMany').mockImplementation(async (filter: any) => { entered(); await gate; return clear(filter); });
  const intervals = vi.spyOn(globalThis, 'setInterval');
  const reset = performReset();
  await clearing;
  try { await stop(); } finally { release(); await reset; }
  expect(intervals).not.toHaveBeenCalled();
  const job = await createImportJob([{ email: 'after-stop@example.test', name: 'Private' }], { autoRule: true }, await actor());
  await new Promise<void>((r) => setImmediate(r));
  expect((await getImportJob(job.id)).status).toBe('queued');
  expect(h.create).not.toHaveBeenCalled();
});
it('failed reset keeps import admission closed until a later successful reset', async () => {
  const admin = await actor();
  const clear = vi.spyOn(h.col.users, 'deleteMany').mockRejectedValueOnce(new Error('store unavailable'));
  await expect(performReset()).rejects.toThrow('store unavailable');
  await expect(createImportJob([{ email: 'unsafe@example.test', name: 'Private' }], { autoRule: true }, admin)).rejects.toMatchObject({ status: 503 });
  clear.mockRestore();
  await performReset();
  const job = await createImportJob([{ email: 'safe@example.test', name: 'Private' }], { autoRule: true }, await actor());
  await vi.waitFor(async () => expect((await getImportJob(job.id)).status).toBe('succeeded'));
});
