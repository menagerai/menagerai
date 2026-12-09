import { describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => {
  const createIndex = vi.fn(async (_spec: Record<string, number>, _options?: unknown) => 'index');
  const col = Object.fromEntries(['users','roles','apps','appGroups','emailRules','sessions','audit','usageDaily','apiKeys','importJobs'].map((k) => [k, { createIndex }]));
  return { col, createIndex, open: vi.fn(async () => ({ col, close: vi.fn() })) };
});
vi.mock('../src/config', () => ({ config: { mongoUri: '', sqlitePath: ':memory:' } }));
vi.mock('../src/store/sqlite-async', () => ({ openSqliteAsync: h.open }));
vi.mock('../src/idp/config', () => ({ refreshProviderConfig: vi.fn() }));
import { connect, close } from '../src/db';

describe('production datastore selection', () => {
  it('uses the off-thread SQLite backend and declares a day-leading usage index', async () => {
    await connect();
    try {
      expect(h.open).toHaveBeenCalledWith(':memory:');
      expect(h.createIndex.mock.calls.some(([spec]) => JSON.stringify(spec) === JSON.stringify({ day: 1 }))).toBe(true);
    } finally { await close(); }
  });
});
