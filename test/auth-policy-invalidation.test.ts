import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openSqlite } from '../src/store/sqlite';
import { StoreBackend } from '../src/store/types';
const h = vi.hoisted(() => ({ col: undefined as any }));
vi.mock('../src/db', () => ({ get col() { return h.col; } }));
vi.mock('../src/audit', () => ({ audit: vi.fn() }));
import { appCached, decideCached, evictAll, userCached } from '../src/decide';
import { createApp, regenerateSecret, renameApp, updateApp } from '../src/services/apps';
import { addGrant, renameRole } from '../src/services/roles';
let backend: StoreBackend;
beforeEach(async () => {
  backend = openSqlite(':memory:'); h.col = backend.col; evictAll();
  await h.col.apps.insertOne({ key: 'a', name: 'A', status: 'active', proxy_secret: 'old', public_paths: [] });
  await h.col.apps.insertOne({ key: 'b', name: 'B', status: 'active', proxy_secret: 'other', public_paths: [] });
  await h.col.roles.insertOne({ key: 'staff', name: 'Staff', grants: [{ app: 'a' }] });
});
afterEach(async () => { evictAll(); await backend.close(); });
it('secret rotation evicts the exact app before returning', async () => {
  const unrelated = await appCached('b');
  await appCached('a');
  const result = await regenerateSecret('a', 'actor');
  expect((await appCached('a'))?.proxy_secret).toBe(result.proxy_secret);
  expect(await appCached('b')).toBe(unrelated);
});
it('app metadata updates retain unrelated app and user cache entries', async () => {
  const unrelated = await appCached('b');
  const { insertedId } = await h.col.users.insertOne({ email: 'u@x', status: 'active', roles: ['staff'] });
  const user = await userCached(insertedId);
  await appCached('a');
  await updateApp('a', { name: 'Renamed' }, 'actor');
  expect((await appCached('a'))?.name).toBe('Renamed');
  expect(await appCached('b')).toBe(unrelated);
  expect(await userCached(insertedId)).toBe(user);
});
it('creating an app invalidates a cached unknown app', async () => {
  expect(await appCached('new')).toBeNull();
  await createApp({ key: 'new' }, 'actor');
  expect(await appCached('new')).toMatchObject({ key: 'new', status: 'active' });
});
it('role grant edits invalidate decisions but retain app metadata and users', async () => {
  const { insertedId } = await h.col.users.insertOne({ email: 'u@x', status: 'active', roles: ['staff'] });
  const user = (await userCached(insertedId))!;
  const app = await appCached('b');
  expect((await decideCached(user, 'b')).allowed).toBe(false);
  await addGrant('staff', 'b', 'actor');
  expect((await decideCached(user, 'b')).allowed).toBe(true);
  expect(await appCached('b')).toBe(app);
  expect(await userCached(insertedId)).toBe(user);
});
it('app rename cascades discard cached user overrides', async () => {
  const { insertedId } = await h.col.users.insertOne({ email: 'u@x', status: 'active', roles: [], app_overrides: [{ app: 'a', effect: 'allow' }] });
  await userCached(insertedId);
  await renameApp('a', 'new', 'actor');
  expect((await userCached(insertedId))?.app_overrides[0].app).toBe('new');
});
it('role rename cascades discard cached user role names', async () => {
  const { insertedId } = await h.col.users.insertOne({ email: 'u@x', status: 'active', roles: ['staff'] });
  await userCached(insertedId);
  await renameRole('staff', 'new', 'actor');
  expect((await userCached(insertedId))?.roles).toEqual(['new']);
});
