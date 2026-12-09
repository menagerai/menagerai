import { afterEach, describe, expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import { openSqlite } from '../src/store/sqlite';
import { openSqliteAsync } from '../src/store/sqlite-async';
import type { StoreBackend } from '../src/store/types';
let backend: StoreBackend | undefined;
afterEach(async () => { await backend?.close(); backend = undefined; });
describe.each(['direct', 'worker'])('SQLite BSON aggregation parity (%s)', (kind) => {
  it('preserves source ObjectIds in scalar and composite group expressions without coercing hex strings', async () => {
    backend = kind === 'worker' ? await openSqliteAsync(':memory:') : openSqlite(':memory:');
    const uid = new ObjectId(), when = new Date('2026-12-09T00:00:00Z');
    await backend.col.usageDaily.insertOne({ user_id: uid, app_key: uid.toHexString(), day: '2026-12-09', last_at: when });
    const scalar = await backend.col.usageDaily.aggregate([{ $group: { _id: '$user_id', count: { $sum: 1 } } }]).toArray();
    expect(scalar[0]._id).toBeInstanceOf(ObjectId);
    expect(scalar[0]._id.equals(uid)).toBe(true);
    const composite = await backend.col.usageDaily.aggregate([{ $group: { _id: { owner: '$user_id', app: '$app_key', day: '$day' }, max_owner: { $max: '$user_id' }, last: { $max: '$last_at' } } }]).toArray();
    expect(composite[0]._id.owner).toBeInstanceOf(ObjectId);
    expect(composite[0]._id.owner.equals(uid)).toBe(true);
    expect(composite[0].max_owner).toBeInstanceOf(ObjectId);
    expect(composite[0]._id.app).toBe(uid.toHexString());
    expect(composite[0]._id.day).toBe('2026-12-09');
    expect(composite[0].last).toBeInstanceOf(Date);
  });
});
