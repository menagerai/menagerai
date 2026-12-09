import { ObjectId } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the DB so appCached/userCached exercise the cache over a controllable
// findOne, and mock config to give short, test-friendly TTLs.
const { appsFindOne, usersFindOne, rolesFind } = vi.hoisted(() => ({ appsFindOne: vi.fn(), usersFindOne: vi.fn(), rolesFind: vi.fn() }));
vi.mock('../src/db', () => ({ col: { apps: { findOne: appsFindOne }, users: { findOne: usersFindOne }, roles: { find: rolesFind } } }));
vi.mock('../src/config', () => ({ config: { appCacheTtlMs: 10_000, userCacheTtlMs: 10_000, decisionCacheTtlMs: 10_000 } }));

import { appCached, decideCached, evictAll, evictUser, userCached } from '../src/decide';

it('authoritative app reads see another process update without a local eviction', async () => {
  appsFindOne.mockResolvedValueOnce({ key: 'remote', status: 'active' }).mockResolvedValue({ key: 'remote', status: 'disabled' });
  await appCached('remote', true);
  expect(await appCached('remote', true)).toMatchObject({ status: 'disabled' });
});
it('authoritative user reads see remote offboarding without a local eviction', async () => {
  const id = new ObjectId();
  usersFindOne.mockResolvedValueOnce({ _id: id, status: 'active' }).mockResolvedValue({ _id: id, status: 'disabled' });
  await userCached(id, true);
  expect(await userCached(id, true)).toMatchObject({ status: 'disabled' });
});
it('gateway decisions use the resolved app and see remote role revocation on the next wave', async () => {
  const user = { _id: new ObjectId(), status: 'active', roles: ['staff'] } as any;
  const app = { key: 'remote', status: 'active' } as any;
  appsFindOne.mockResolvedValue(app);
  rolesFind.mockReturnValueOnce({ toArray: async () => [{ key: 'staff', grants: [{ app: 'remote' }] }] })
    .mockReturnValue({ toArray: async () => [] });
  expect((await decideCached(user, 'remote', app)).allowed).toBe(true);
  expect((await decideCached(user, 'remote', app)).allowed).toBe(false);
  expect(appsFindOne).not.toHaveBeenCalled();
});
import { globToRegExp, matchesPublic } from '../src/gateway-logic';

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
it('coalesces a simultaneous app-cache miss', async () => {
  const held = gate<any>();
  appsFindOne.mockReturnValue(held.promise);
  const requests = Array.from({ length: 30 }, () => appCached('wave'));
  await Promise.resolve();
  expect(appsFindOne).toHaveBeenCalledTimes(1);
  held.resolve({ key: 'wave' });
  await Promise.all(requests);
});
it('does not let an invalidated app read overwrite a newer cache fill', async () => {
  const old = gate<any>();
  appsFindOne.mockReturnValueOnce(old.promise).mockResolvedValue({ key: 'demo', status: 'disabled' });
  const request = appCached('demo');
  evictAll();
  await appCached('demo');
  old.resolve({ key: 'demo', status: 'active' });
  await request;
  expect(await appCached('demo')).toMatchObject({ status: 'disabled' });
});
it('coalesces user misses and fences an invalidated user read', async () => {
  const id = new ObjectId();
  const old = gate<any>();
  usersFindOne.mockReturnValueOnce(old.promise).mockResolvedValue({ _id: id, status: 'disabled' });
  const reads = [userCached(id), userCached(id)];
  await Promise.resolve();
  expect(usersFindOne).toHaveBeenCalledTimes(1);
  evictUser(String(id));
  await userCached(id);
  old.resolve({ _id: id, status: 'active' });
  await Promise.all(reads);
  expect(await userCached(id)).toMatchObject({ status: 'disabled' });
});
it('global invalidation also drops cached user documents after rename cascades', async () => {
  const id = new ObjectId();
  usersFindOne.mockResolvedValueOnce({ _id: id, roles: ['old'] }).mockResolvedValue({ _id: id, roles: ['new'] });
  await userCached(id);
  evictAll();
  expect(await userCached(id)).toMatchObject({ roles: ['new'] });
});
it('coalesces decision misses and fences stale decisions after invalidation', async () => {
  const user = { _id: new ObjectId(), status: 'active', roles: ['staff'] } as any;
  const held = gate<any[]>();
  const started = gate<void>();
  appsFindOne.mockResolvedValue({ key: 'demo', status: 'active' });
  rolesFind.mockReturnValueOnce({ toArray: () => { started.resolve(); return held.promise; } })
    .mockReturnValue({ toArray: async () => [] });
  const reads = Array.from({ length: 20 }, () => decideCached(user, 'demo'));
  await started.promise;
  expect(rolesFind).toHaveBeenCalledTimes(1);
  expect(appsFindOne).toHaveBeenCalledTimes(1);
  evictAll();
  expect((await decideCached(user, 'demo')).allowed).toBe(false);
  held.resolve([{ key: 'staff', grants: [{ app: 'demo' }] }]);
  await Promise.all(reads);
  expect((await decideCached(user, 'demo')).allowed).toBe(false);
});
it('cleans up a rejected loader so subsequent reads can retry', async () => {
  appsFindOne.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ key: 'retry' });
  await expect(appCached('retry')).rejects.toThrow('offline');
  expect(await appCached('retry')).toMatchObject({ key: 'retry' });
});

beforeEach(() => {
  appsFindOne.mockReset();
  usersFindOne.mockReset();
  rolesFind.mockReset();
  evictAll();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('appCached', () => {
  it('hits Mongo once, then serves from cache within the TTL', async () => {
    appsFindOne.mockResolvedValue({ key: 'demo', status: 'active' });
    const a = await appCached('demo');
    const b = await appCached('demo');
    expect(a).toEqual(b);
    expect(appsFindOne).toHaveBeenCalledTimes(1);
  });

  it('caches per key independently', async () => {
    appsFindOne.mockImplementation(async (q: { key: string }) => ({ key: q.key, status: 'active' }));
    await appCached('a');
    await appCached('b');
    await appCached('a');
    expect(appsFindOne).toHaveBeenCalledTimes(2);
  });

  it('evictAll() forces a refetch (app edits take effect immediately)', async () => {
    appsFindOne.mockResolvedValue({ key: 'demo', status: 'active' });
    await appCached('demo');
    evictAll();
    await appCached('demo');
    expect(appsFindOne).toHaveBeenCalledTimes(2);
  });

  it('re-fetches after the TTL expires', async () => {
    vi.useFakeTimers();
    appsFindOne.mockResolvedValue({ key: 'demo', status: 'active' });
    await appCached('demo');
    vi.advanceTimersByTime(10_001);
    await appCached('demo');
    expect(appsFindOne).toHaveBeenCalledTimes(2);
  });
});

describe('userCached', () => {
  it('serves from cache within the TTL and refetches after evictUser', async () => {
    const id = new ObjectId();
    usersFindOne.mockResolvedValue({ _id: id, status: 'active' });
    await userCached(id);
    await userCached(id);
    expect(usersFindOne).toHaveBeenCalledTimes(1);
    evictUser(String(id)); // e.g. offboarding / role change
    await userCached(id);
    expect(usersFindOne).toHaveBeenCalledTimes(2);
  });
});

describe('globToRegExp memoization', () => {
  it('returns the identical compiled RegExp for the same pattern', () => {
    expect(globToRegExp('/api/public/**')).toBe(globToRegExp('/api/public/**'));
  });
  it('still matches correctly after memoization', () => {
    const paths = [{ method: 'GET', pattern: '/api/public/**' }];
    expect(matchesPublic(paths, 'GET', '/api/public/x/y')).toBe(true);
    expect(matchesPublic(paths, 'GET', '/api/private')).toBe(false);
  });
});
