import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ObjectId } from 'mongodb';
import { openSqlite } from '../src/store/sqlite';
import type { StoreBackend } from '../src/store/types';
const h = vi.hoisted(() => ({ col: {} as any, create: vi.fn() }));
vi.mock('../src/db', () => ({ get col() { return h.col; } }));
vi.mock('../src/idp', () => ({ getIdentityProvider: () => ({ provisioning: { createUser: h.create } }) }));
import { importRoster } from '../src/services/users';
import { createImportJob, getImportJob, resumeImportJob } from '../src/services/import-jobs';
let backend: StoreBackend;
const actor = new ObjectId().toHexString();
beforeEach(async () => {
  backend = openSqlite(':memory:'); h.col = backend.col; h.create.mockReset();
  await h.col.users.insertOne({ _id: new ObjectId(actor), email: 'admin@example.test', status: 'active', roles: ['system_admin'] });
  await h.col.emailRules.insertOne({ type: 'domain', pattern: 'example.test', status: 'active' });
});
afterEach(async () => { await backend.close(); });
it('real durable import drains started provisioning, retains reconciliation outcomes and never replays uncertainty', async () => {
  let reject!: (e: Error) => void;
  let release!: () => void;
  const delayed = new Promise<{ id: string }>((_, r) => { reject = r; });
  const sibling = new Promise<void>((r) => { release = r; });
  h.create.mockImplementation(async ({ email }) => {
    if (email === 'u0@example.test') return delayed;
    await sibling;
    return { id: `idp-${email}` };
  });
  const roster = Array.from({ length: 30 }, (_, i) => ({ email: `u${i}@example.test`, name: '' }));
  const job = await createImportJob(roster, {}, actor, 'uncertain');
  await vi.waitFor(() => expect(h.create).toHaveBeenCalledTimes(4));
  reject(new Error('timeout after remote write')); // remote may have committed
  await new Promise((r) => setTimeout(r, 0));
  expect((await getImportJob(job.id)).status).toBe('running');
  release();
  await vi.waitFor(async () => expect((await getImportJob(job.id)).status).toBe('needs_review'));
  const done = await getImportJob(job.id);
  expect(done.processed).toBe(0); // no false confirmed checkpoint
  expect(done.result.counts.created).toBe(3);
  expect(done.result.problems).toContainEqual({ email: 'u0@example.test', reason: 'provisioning_uncertain' });
  expect((done.result as any).outcomes).toContainEqual(expect.objectContaining({ email: 'u1@example.test', status: 'created', idpUserId: 'idp-u1@example.test', userId: expect.any(String) }));
  expect(await h.col.users.findOne({ email: 'u0@example.test' })).toBeNull();
  await expect(resumeImportJob(job.id, actor)).rejects.toThrow();
  expect((await createImportJob(roster, {}, actor, 'uncertain')).id).toBe(job.id);
  expect(h.create).toHaveBeenCalledTimes(4);
});
it('retains confirmed remote IDs and sibling progress if local persistence cannot be confirmed', async () => {
  h.create.mockImplementation(async ({ email }) => ({ id: `idp-${email}` }));
  const insert = h.col.users.insertOne.bind(h.col.users);
  vi.spyOn(h.col.users, 'insertOne').mockImplementation(async (user: any) => {
    if (user.email === 'broken@example.test') throw new Error('local acknowledgement lost');
    return insert(user);
  });
  const job = await createImportJob([{ email: 'broken@example.test', name: '' }, { email: 'known@example.test', name: '' }], {}, actor);
  await vi.waitFor(async () => expect((await getImportJob(job.id)).status).toBe('needs_review'));
  const done = await getImportJob(job.id);
  expect(done.result.counts.created).toBe(1);
  expect(done.result.outcomes).toContainEqual({ email: 'broken@example.test', status: 'local_write_uncertain', idpUserId: 'idp-broken@example.test' });
  expect(done.result.outcomes).toContainEqual(expect.objectContaining({ email: 'known@example.test', status: 'created' }));
  await expect(resumeImportJob(job.id, actor)).rejects.toThrow();
  vi.restoreAllMocks();
});
it('definite row validation failures settle normally without any external write', async () => {
  const job = await createImportJob([{ email: 'not-an-email', name: '' }], {}, actor);
  await vi.waitFor(async () => expect((await getImportJob(job.id)).status).toBe('succeeded'));
  const done = await getImportJob(job.id);
  expect(done.result.counts.invalid).toBe(1);
  expect(done.result.problems).toEqual([{ email: 'not-an-email', reason: 'invalid' }]);
  expect(h.create).not.toHaveBeenCalled();
});
it('legacy synchronous imports retain best-effort local creation on IdP failure', async () => {
  h.create.mockRejectedValue(new Error('timeout'));
  const result = await importRoster([{ email: 'legacy@example.test', name: '' }], {}, actor);
  expect(result.counts.created).toBe(1);
  expect(result.counts.logtoFailed).toBe(1);
  expect(result).not.toHaveProperty('uncertain');
  expect(result).not.toHaveProperty('outcomes');
});
