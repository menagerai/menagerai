import { ObjectId } from 'mongodb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ aggregate: vi.fn(), apps: vi.fn(), users: vi.fn() }));
vi.mock('../src/db', () => ({ col: { usageDaily: { aggregate: h.aggregate }, apps: { find: h.apps }, users: { find: h.users } } }));
vi.mock('../src/config', () => ({ config: { timezone: 'UTC' } }));
import * as usage from '../src/usage';
const a = new ObjectId(); const b = new ObjectId(); const deleted = new ObjectId();
const cursor = (rows: unknown[]) => ({ toArray: async () => rows });
beforeEach(() => {
  vi.clearAllMocks();
  usage.clearDashboardActivityCache?.();
  h.aggregate.mockReturnValueOnce(cursor([
    { _id: { key: 'busy', day: '2026-09-10' }, count: 50 },
    { _id: { key: 'llm', day: '2026-09-10' }, count: 20 },
    { _id: { key: 'busy', day: '2026-08-01' }, count: 80 },
  ])).mockReturnValueOnce(cursor([
    { _id: { key: a, day: '2026-09-10' }, count: 50 },
    { _id: { key: b, day: '2026-09-10' }, count: 20 },
    { _id: { key: deleted, day: '2026-09-10' }, count: 99999 },
  ]));
  h.apps.mockReturnValue({ project: () => cursor([{ key: 'busy', name: 'Busy' }, { key: 'llm', name: 'LLM' }]) });
  h.users.mockReturnValue({ project: () => cursor([{ _id: a, email: 'a@x' }, { _id: b, email: 'b@x' }]) });
});
describe('dashboard activity snapshot', () => {
  it('shares fixed aggregate reads across initial/lazy rankings and arbitrary card counts', async () => {
    const first = await usage.dashboardActivitySnapshot('2026-08-01');
    const second = await usage.dashboardActivitySnapshot('2026-08-01');
    expect(first).toBe(second);
    expect(h.aggregate).toHaveBeenCalledTimes(2);
    expect(h.apps).toHaveBeenCalledTimes(1);
    expect(h.users).toHaveBeenCalledTimes(1);
    const initial = await usage.topAppsByActivity('2026-09-01', 1, undefined, first);
    const boost = { totals: new Map([['llm', { spend: 100, tokens: 10000 }]]), boostMax: 1, costShare: 0.7 };
    const lazy = await usage.topAppsByActivity('2026-09-01', 1, boost, second);
    expect(initial[0]).toMatchObject({ app_key: 'busy', active: 50 });
    expect(lazy[0].app_key).toBe('llm');
    expect(first.appCounts.get('busy')?.get('2026-08-01')).toBe(80);
    const users = await usage.topUsersByActivity('2026-09-01', 10, undefined, first);
    expect(users.map((u) => u.user_id)).toEqual([String(a), String(b)]);
    expect(h.aggregate).toHaveBeenCalledTimes(2);
    expect(h.apps).toHaveBeenCalledTimes(1);
    expect(h.users).toHaveBeenCalledTimes(1);
  });
  it('expires snapshots after five seconds instead of freezing activity', async () => {
    vi.useFakeTimers();
    try {
      await usage.dashboardActivitySnapshot('2026-08-01');
      await vi.advanceTimersByTimeAsync(5000);
      h.aggregate.mockReturnValue(cursor([]));
      const next = await usage.dashboardActivitySnapshot('2026-08-01');
      expect(next.appCounts.size).toBe(0);
      expect(h.aggregate).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); }
  });
});
