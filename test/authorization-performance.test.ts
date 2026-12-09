import express from 'express';
import request from 'supertest';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ apps: vi.fn(), roles: vi.fn(), users: vi.fn(), info: vi.fn(), groups: vi.fn() }));
vi.mock('../src/db', () => ({ col: {
  apps: { find: h.apps, findOne: async ({ key }: { key: string }) => apps.find(a => a.key === key) || null }, roles: { find: h.roles }, users: { findOne: h.users },
} }));
vi.mock('../src/idp', () => ({ getIdentityProvider: () => ({ userinfo: h.info }) }));
vi.mock('../src/services/app-groups', () => ({ listGroups: h.groups }));
import { accessRouter } from '../src/routes/access';
import { portalRouter } from '../src/routes/portal';

const user = { _id: 'u', status: 'active', roles: ['staff'], app_overrides: [{ app: 'b', effect: 'deny' }] };
const apps = ['a', 'b', 'c'].map(key => ({ key, name: key, status: 'active' }));
function cursor(rows: unknown[]) { return { sort: () => cursor(rows), toArray: async () => rows }; }
beforeEach(() => {
  vi.clearAllMocks();
  h.apps.mockReturnValue(cursor(apps));
  h.roles.mockReturnValue(cursor([{ key: 'staff', grants: apps.map(a => ({ app: a.key })) }]));
  h.users.mockResolvedValue(user);
  h.info.mockResolvedValue({ sub: 'sub' });
  h.groups.mockResolvedValue([]);
});
function api() { const app = express(); app.use(express.json()); app.use(accessRouter); return app; }
it('coalesces concurrent identity-provider token misses', async () => {
  let release!: (value: { sub: string }) => void;
  h.info.mockReturnValue(new Promise(resolve => { release = resolve; }));
  const app = express();
  let entered = 0;
  app.use(express.json());
  app.use((_req, _res, next) => { entered++; next(); if (entered === 2) release({ sub: 'sub' }); });
  app.use(accessRouter);
  const call = () => request(app).post('/api/access/batch-check').set('Authorization', 'Bearer simultaneous').send({ apps: ['a'] });
  const responses = await Promise.all([call(), call()]);
  expect(responses.map(r => r.status)).toEqual([200, 200]);
  expect(h.info).toHaveBeenCalledTimes(1);
});
it('does not retain an invalid-token response as a negative cache entry', async () => {
  h.info.mockResolvedValueOnce(null).mockResolvedValue({ sub: 'sub' });
  const call = () => request(api()).post('/api/access/batch-check').set('Authorization', 'Bearer retry-invalid').send({ apps: ['a'] });
  expect((await call()).status).toBe(401);
  expect((await call()).status).toBe(200);
  expect(h.info).toHaveBeenCalledTimes(2);
});
it('batch loads one subject/user/role/app set and preserves duplicate result order', async () => {
  const res = await request(api()).post('/api/access/batch-check').set('Authorization', 'Bearer batch').send({ apps: ['c', 'b', 'c', 'missing', 'a'] });
  expect(res.status).toBe(200);
  expect(res.body.results).toEqual([
    { app: 'c', allowed: true }, { app: 'b', allowed: false }, { app: 'c', allowed: true },
    { app: 'missing', allowed: false }, { app: 'a', allowed: true },
  ]);
  expect(h.info).toHaveBeenCalledTimes(1);
  expect(h.users).toHaveBeenCalledTimes(1);
  expect(h.roles).toHaveBeenCalledTimes(1);
  expect(h.apps).toHaveBeenCalledExactlyOnceWith({ key: { $in: ['c', 'b', 'missing', 'a'] } });
});
it.each([null, 'a', [null], [{}], [''], Array(201).fill('a')])('rejects malformed or oversized batch input %j before doing identity IO', async (apps) => {
  const res = await request(api()).post('/api/access/batch-check').set('Authorization', 'Bearer invalid').send({ apps });
  expect(res.status).toBe(400);
  expect(h.info).not.toHaveBeenCalled();
  expect(h.users).not.toHaveBeenCalled();
});
it('launcher authorizes supplied app docs with one role load and no per-app lookup', async () => {
  const app = express();
  app.use((req, res, next) => { req.user = user as never; res.render = ((_view: string, data: unknown) => res.json(data)) as never; next(); });
  app.use(portalRouter);
  const res = await request(app).get('/');
  expect(res.status).toBe(200);
  expect(res.body.sections[0].apps.map((a: { key: string }) => a.key)).toEqual(['a', 'c']);
  expect(h.roles).toHaveBeenCalledTimes(1);
  expect(h.apps).toHaveBeenCalledTimes(1);
});
