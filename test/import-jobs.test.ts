import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openSqlite } from '../src/store/sqlite';
import type { StoreBackend } from '../src/store/types';
const h = vi.hoisted(() => ({ col: {} as any, run: vi.fn() }));
vi.mock('../src/db', () => ({ get col() { return h.col; } }));
vi.mock('../src/services/users', () => ({ importRoster: h.run }));
import { BSON, ObjectId } from 'mongodb';
import { createImportJob, getImportJob, resumeImportJob } from '../src/services/import-jobs';
const actor = new ObjectId().toHexString();
let backend: StoreBackend;
beforeEach(async () => { backend = openSqlite(':memory:'); h.col = backend.col; await h.col.importJobs.createIndex({ key: 1 }, { unique: true }); await h.col.users.insertOne({ _id: new ObjectId(actor), email: 'admin@example.test', status: 'active', roles: ['system_admin'] }); h.run.mockReset(); h.run.mockImplementation(async (rows) => ({ counts: { total: rows.length, created: rows.length, existing: 0, invalid: 0, notAllowed: 0, duplicate: 0, rulesCreated: 0, logtoFailed: 0 }, problems: [], role: null })); });
afterEach(async () => { await new Promise((r) => setTimeout(r, 10)); await backend.close(); });
async function terminal(id: string) {
  for (let i = 0; i < 100; i++) { const job = await getImportJob(id); if (job.status !== 'queued' && job.status !== 'running') return job; await new Promise((r) => setTimeout(r, 1)); }
  throw new Error('Job did not settle');
}
describe('persistent import jobs', () => {
  it('returns one idempotent job, checkpoints progress, and hides its private roster', async () => {
    const input = [{ email: 'one@example.test', name: '' }];
    const first = await createImportJob(input, {}, actor, 'same-operation');
    const second = await createImportJob(input, {}, actor, 'same-operation');
    expect(second.id).toBe(first.id);
    const done = await terminal(first.id);
    expect(done.status).toBe('succeeded');
    expect(done.processed).toBe(1);
    expect((done as any).roster).toBeUndefined();
    expect(h.run).toHaveBeenCalledTimes(1);
  });
  it('reuses omitted options after the actual driver codec stores undefined as null', async () => {
    const roster = [{ email: 'one@example.test', name: '' }];
    const options = { role: undefined, autoRule: false, source: undefined };
    const first = await createImportJob(roster, options, actor, 'optional-retry');
    await terminal(first.id);
    const stored = await h.col.importJobs.findOne({ _id: new ObjectId(first.id) });
    const persisted = BSON.deserialize(BSON.serialize(options, { ignoreUndefined: false }));
    await h.col.importJobs.updateOne({ _id: stored._id }, { $set: { options: persisted } });
    expect((await createImportJob(roster, options, actor, 'optional-retry')).id).toBe(first.id);
    expect(h.run).toHaveBeenCalledTimes(1);
    await expect(createImportJob(roster, { autoRule: true }, actor, 'optional-retry')).rejects.toMatchObject({ status: 409 });
  });
  it('recovers an insert acknowledgement loss with backend-normalized optional fields', async () => {
    const original = h.col.importJobs.insertOne.bind(h.col.importJobs);
    const insert = vi.spyOn(h.col.importJobs, 'insertOne').mockImplementationOnce(async (job: any) => {
      await original({ ...job, options: BSON.deserialize(BSON.serialize(job.options, { ignoreUndefined: false })) });
      throw new Error('Synthetic lost insert acknowledgement');
    });
    const first = await createImportJob([{ email: 'one@example.test', name: '' }], { role: undefined, autoRule: undefined, source: undefined }, actor, 'lost-ack');
    insert.mockRestore();
    expect((await terminal(first.id)).status).toBe('succeeded');
    expect(h.run).toHaveBeenCalledTimes(1);
  });
  it('counts duplicates across chunk boundaries without provisioning twice', async () => {
    const roster = Array.from({ length: 25 }, (_, i) => ({ email: `u${i}@example.test`, name: '' }));
    roster.push(roster[0]);
    const first = await createImportJob(roster, {}, actor);
    const done = await terminal(first.id);
    expect(done.result.counts.created).toBe(25);
    expect(done.result.counts.duplicate).toBe(1);
    expect(done.result.counts.total).toBe(26);
  });
  it('does not blindly retry a chunk with an ambiguous provisioning failure', async () => {
    h.run.mockRejectedValue(new Error('interrupted write'));
    const first = await createImportJob([{ email: 'one@example.test', name: '' }], {}, actor);
    const done = await terminal(first.id);
    expect(done.status).toBe('needs_review');
    await expect(resumeImportJob(first.id, actor)).rejects.toThrow();
    expect(h.run).toHaveBeenCalledTimes(1);
  });
});
