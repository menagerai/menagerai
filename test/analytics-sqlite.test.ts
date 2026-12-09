import { ObjectId } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import type { Collections } from '../src/store/types';
const h = vi.hoisted(() => ({ col: null as unknown as Collections }));
vi.mock('../src/db', () => ({ get col() { return h.col; } }));
vi.mock('../src/config', () => ({ config: { timezone: 'UTC' } }));
import { openSqliteAsync } from '../src/store/sqlite-async';
import { dashboardActivitySnapshot, clearDashboardActivityCache, topAppsByActivity, topUsersByActivity } from '../src/usage';

describe('dashboard analytics on the real off-thread SQLite backend', () => {
  it('groups composite entity/day keys and joins ObjectIds without raw-history card queries', async () => {
    const backend = await openSqliteAsync(':memory:'); h.col = backend.col;
    clearDashboardActivityCache();
    try {
      const id = new ObjectId(); const deleted = new ObjectId();
      await h.col.usageDaily.createIndex({ day: 1 });
      await h.col.users.insertOne({ _id: id, email: 'synthetic@example.test', status: 'active', roles: [] } as never);
      await h.col.apps.insertOne({ key: 'synthetic', name: 'Synthetic', status: 'active' } as never);
      for (const row of [
        { user_id: id, app_key: 'synthetic', day: '2026-09-10' },
        { user_id: id, app_key: 'synthetic', day: '2026-09-11' },
        { user_id: deleted, app_key: 'synthetic', day: '2026-09-11' },
        { user_id: id, app_key: 'synthetic', day: '2020-01-01' },
      ]) await h.col.usageDaily.insertOne({ ...row, first_at: new Date(), last_at: new Date() });
      const snapshot = await dashboardActivitySnapshot('2026-09-01');
      expect([...snapshot.appCounts.get('synthetic')!]).toEqual([['2026-09-10', 1], ['2026-09-11', 2]]);
      expect(await topAppsByActivity('2026-09-11', 1, undefined, snapshot)).toEqual([{ app_key: 'synthetic', name: 'Synthetic', active: 2 }]);
      expect(await topUsersByActivity('2026-09-01', 10, undefined, snapshot)).toEqual([{ user_id: String(id), email: 'synthetic@example.test', name: undefined, active: 2 }]);
    } finally { clearDashboardActivityCache(); await backend.close(); }
  });
});
