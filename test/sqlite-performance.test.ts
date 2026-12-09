import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { ObjectId } from 'mongodb';
import { openSqlite } from '../src/store/sqlite';
import type { StoreBackend } from '../src/store/types';

let backend: StoreBackend | undefined;
afterEach(async () => { vi.restoreAllMocks(); await backend?.close(); backend = undefined; });

describe('SQLite execution budgets and SQL parity', () => {
  it('pushes recent ordering and limit into SQL before hydration', async () => {
    backend = openSqlite(':memory:');
    await backend.col.audit.createIndex({ created_at: -1 });
    for (let i = 0; i < 250; i++) await backend.col.audit.insertOne({ created_at: new Date(i * 1000), payload: 'large'.repeat(50) });
    const prepare = vi.spyOn(Database.prototype, 'prepare');
    const rows = await backend.col.audit.find().sort({ created_at: -1 }).limit(3).toArray();
    expect(rows.map((r) => +r.created_at)).toEqual([249000, 248000, 247000]);
    expect(prepare.mock.calls.some(([sql]) => /SELECT.*ORDER BY.*LIMIT/is.test(sql))).toBe(true);
  });

  it('uses a full index ordering for tied recent timestamps and hydrates only the limit', async () => {
    backend = openSqlite(':memory:');
    const collection = backend.col.audit as any;
    // Simulate the ascending managed index produced by older revisions.
    collection.db.exec("ALTER TABLE audit_logs ADD COLUMN created_at TEXT GENERATED ALWAYS AS (json_extract(doc, '$.created_at')) VIRTUAL");
    collection.db.exec('CREATE INDEX idx_audit_logs_created_at ON audit_logs(created_at)');
    await collection.createIndex({ created_at: -1 });
    for (let i = 0; i < 500; i++) await collection.insertOne({ created_at: new Date(0), position: i });
    const hydrate = vi.spyOn(collection, 'hydrate');
    const prepare = vi.spyOn(Database.prototype, 'prepare');
    const rows = await collection.find().sort({ created_at: -1 }).limit(3).toArray();
    expect(rows.map((r: any) => r.position)).toEqual([0, 1, 2]);
    expect(hydrate).toHaveBeenCalledTimes(3);
    const sql = prepare.mock.calls.find(([text]) => /SELECT id,.*FROM audit_logs.*ORDER BY.*LIMIT/is.test(text))![0];
    const plan = collection.db.prepare('EXPLAIN QUERY PLAN ' + sql).all();
    expect(plan.some((row: any) => /USING INDEX/.test(row.detail))).toBe(true);
    expect(plan.some((row: any) => /TEMP B-TREE/.test(row.detail))).toBe(false);
    expect(collection.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_audit_logs_created_at'").get()).toBeUndefined();
  });

  it('limits findOne at the database instead of loading every match', async () => {
    backend = openSqlite(':memory:');
    await backend.col.users.insertOne({ email: 'first@example.test', status: 'active' });
    await backend.col.users.insertOne({ email: 'second@example.test', status: 'active' });
    const prepare = vi.spyOn(Database.prototype, 'prepare');
    expect((await backend.col.users.findOne({ status: 'active' }))?.email).toBe('first@example.test');
    expect(prepare.mock.calls.some(([sql]) => /SELECT.*LIMIT/is.test(sql))).toBe(true);
  });

  it('supports logical filters, missing/null and date ranges without early limiting', async () => {
    backend = openSqlite(':memory:');
    await backend.col.users.insertOne({ email: 'A@example.test', score: 2, name: null });
    await backend.col.users.insertOne({ email: 'B@example.test', score: 20 });
    await backend.col.users.insertOne({ email: 'C@example.test', score: 30, name: 'Carol' });
    const found = await backend.col.users.find({ $or: [{ email: { $regex: '^b@', $options: 'i' } }, { score: { $gte: 25, $lte: 35 } }] }).sort({ score: -1 }).limit(1).toArray();
    expect(found[0].email).toBe('C@example.test');
    expect((await backend.col.users.find({ name: null }).toArray()).length).toBe(2);
    expect((await backend.col.users.find({ name: { $exists: false } }).toArray()).length).toBe(1);
    await backend.col.sessions.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });
    await backend.col.sessions.insertOne({ _id: 'live', expires_at: new Date('2026-12-10T00:00:00Z') });
    await backend.col.sessions.insertOne({ _id: 'old', expires_at: new Date('2026-12-01T00:00:00Z') });
    expect((await backend.col.sessions.find({ expires_at: { $gt: new Date('2026-12-09T00:00:00Z') } }).toArray()).map((s) => s._id)).toEqual(['live']);
  });

  it('pushes grouping and ranking into SQL and preserves grouped values', async () => {
    backend = openSqlite(':memory:');
    const uid = new ObjectId();
    await backend.col.usageDaily.insertOne({ user_id: uid, app_key: 'a', day: '2026-12-08', last_at: new Date('2026-12-08T12:00:00Z') });
    await backend.col.usageDaily.insertOne({ user_id: uid, app_key: 'a', day: '2026-12-09', last_at: new Date('2026-12-09T12:00:00Z') });
    const prepare = vi.spyOn(Database.prototype, 'prepare');
    const rows = await backend.col.usageDaily.aggregate([{ $match: { day: { $gte: '2026-12-01' } } }, { $group: { _id: '$user_id', count: { $sum: 1 }, last: { $max: '$last_at' } } }, { $sort: { count: -1 } }, { $limit: 1 }]).toArray();
    expect(rows[0]._id).toBeInstanceOf(ObjectId);
    expect(rows[0]._id.equals(uid)).toBe(true);
    expect(rows[0].count).toBe(2);
    expect(new Date(rows[0].last).toISOString()).toBe('2026-12-09T12:00:00.000Z');
    expect(prepare.mock.calls.some(([sql]) => /GROUP BY/is.test(sql))).toBe(true);
  });

  it('preserves boolean/object/null projection values and omits missing fields', async () => {
    backend = openSqlite(':memory:');
    await backend.col.users.insertOne({ email: 'typed@example.test', enabled: true, name: null, metadata: { valid: false } });
    const rows = await backend.col.users.find().project({ enabled: 1, name: 1, metadata: 1, missing: 1, _id: 0 }).toArray();
    expect(rows).toEqual([{ enabled: true, name: null, metadata: { valid: false } }]);
  });

  it('creates a real indexed expiry path and rejects unsafe field identifiers', async () => {
    backend = openSqlite(':memory:');
    expect(await backend.col.sessions.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 })).not.toBe('ttl-noop');
    await expect(backend.col.users.createIndex({ 'name"; DROP TABLE users; --': 1 })).rejects.toThrow(/field/i);
    await backend.col.users.insertOne({ email: 'intact@example.test' });
    expect((await backend.col.users.find().toArray()).length).toBe(1);
  });
});
