import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openSqlite } from '../src/store/sqlite';
import type { StoreBackend } from '../src/store/types';
const h = vi.hoisted(() => ({ col: {} as any, audit: vi.fn(async () => {}) }));
vi.mock('../src/db', () => ({ get col() { return h.col; } }));
vi.mock('../src/audit', () => ({ audit: h.audit }));
import { moveGroup, reorderGroups } from '../src/services/app-groups';
import { importRoster } from '../src/services/users';
vi.mock('../src/idp', () => ({ getIdentityProvider: () => null }));
let backend: StoreBackend;
beforeEach(async () => { backend = openSqlite(':memory:'); h.col = backend.col; h.audit.mockClear(); });
afterEach(async () => { await backend.close(); vi.restoreAllMocks(); });

describe('service workload budgets', () => {
  it('only writes the two changed group positions for an adjacent move', async () => {
    for (let i = 0; i < 30; i++) await h.col.appGroups.insertOne({ key: `g${i}`, name: `Group${i}`, position: i });
    const update = vi.spyOn(h.col.appGroups, 'updateOne');
    await moveGroup('g10', 'up', 'test');
    expect(update).toHaveBeenCalledTimes(2);
    expect((await h.col.appGroups.find().sort({ position: 1 }).toArray())[9].key).toBe('g10');
  });
  it('preserves ordering with sparse persisted positions', async () => {
    await h.col.appGroups.insertOne({ key: 'a', name: 'Zulu', position: 1 });
    await h.col.appGroups.insertOne({ key: 'b', name: 'Beta', position: 4 });
    await h.col.appGroups.insertOne({ key: 'c', name: 'Alpha', position: 8 });
    await moveGroup('c', 'up', 'test');
    expect((await h.col.appGroups.find().sort({ position: 1, name: 1 }).toArray()).map((g: any) => g.key)).toEqual(['a', 'c', 'b']);
  });
  it('repairs tied positions when moving a group', async () => {
    for (const [key, name, position] of [['a', 'Alpha', 0], ['b', 'Beta', 0], ['c', 'Gamma', 4]]) await h.col.appGroups.insertOne({ key, name, position });
    await moveGroup('b', 'up', 'test');
    const rows = await h.col.appGroups.find().sort({ position: 1, name: 1 }).toArray();
    expect(rows.map((g: any) => g.key)).toEqual(['b', 'a', 'c']);
    expect(rows.map((g: any) => g.position)).toEqual([0, 1, 2]);
  });
  it('normalizes tied slots even when the requested key order is unchanged', async () => {
    await h.col.appGroups.insertOne({ key: 'a', name: 'Alpha', position: 0 });
    await h.col.appGroups.insertOne({ key: 'b', name: 'Beta', position: 0 });
    await reorderGroups(['a', 'b'], 'test');
    expect((await h.col.appGroups.find().sort({ position: 1 }).toArray()).map((g: any) => g.position)).toEqual([0, 1]);
  });
  it('does not rewrite an unchanged group order', async () => {
    await h.col.appGroups.insertOne({ key: 'one', name: 'One', position: 0 });
    const update = vi.spyOn(h.col.appGroups, 'updateOne');
    await reorderGroups(['one'], 'test');
    expect(update).not.toHaveBeenCalled();
  });
  it('batch-loads existing import users instead of querying every email', async () => {
    await h.col.emailRules.insertOne({ type: 'domain', pattern: 'example.test', status: 'active' });
    const findOne = vi.spyOn(h.col.users, 'findOne');
    const result = await importRoster(Array.from({ length: 50 }, (_, i) => ({ email: `u${i}@example.test`, name: '' })), {}, 'test');
    expect(result.counts.created).toBe(50);
    expect(findOne).not.toHaveBeenCalled();
  });
  it('rejects oversized imports before any per-row work', async () => {
    await expect(importRoster(Array.from({ length: 5001 }, () => ({ email: 'x@example.test', name: '' })), {}, 'test')).rejects.toThrow();
  });
});
