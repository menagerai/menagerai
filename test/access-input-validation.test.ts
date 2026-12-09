import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openSqlite } from '../src/store/sqlite';
import type { StoreBackend } from '../src/store/types';

const h = vi.hoisted(() => ({ col: {} as any, userinfo: vi.fn(), createUser: vi.fn() }));
vi.mock('../src/db', () => ({ get col() { return h.col; } }));
vi.mock('../src/idp', () => ({ getIdentityProvider: () => ({ userinfo: h.userinfo, createUser: h.createUser }) }));
import { accessRouter } from '../src/routes/access';
import { appCached, evictAll } from '../src/decide';

let backend: StoreBackend;
let api: ReturnType<typeof express>;
let appRead: ReturnType<typeof vi.spyOn>;
let userRead: ReturnType<typeof vi.spyOn>;
let userInsert: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  vi.clearAllMocks();
  evictAll();
  backend = openSqlite(':memory:');
  h.col = backend.col;
  await h.col.users.insertOne({ email: 'member@example.test', logto_user_id: 'subject', status: 'active', roles: ['staff'] });
  for (const key of ['allowed', 'denied', ' allowed ']) {
    await h.col.apps.insertOne({ key, name: key, status: 'active' });
  }
  await h.col.roles.insertOne({ key: 'staff', grants: [{ app: 'allowed' }] });
  h.userinfo.mockResolvedValue({ sub: 'subject' });
  appRead = vi.spyOn(h.col.apps, 'findOne');
  userRead = vi.spyOn(h.col.users, 'findOne');
  userInsert = vi.spyOn(h.col.users, 'insertOne');
  api = express();
  api.use(express.json());
  api.use(express.urlencoded({ extended: true }));
  api.use(accessRouter);
});
afterEach(async () => { vi.restoreAllMocks(); evictAll(); await backend.close(); });

function check() { return request(api).post('/api/access/check').set('Authorization', 'Bearer valid-input-test'); }
function expectNoAuthorizationWork() {
  expect(userRead).not.toHaveBeenCalled();
  expect(appRead).not.toHaveBeenCalled();
  expect(userInsert).not.toHaveBeenCalled();
  expect(h.createUser).not.toHaveBeenCalled();
}

describe.each([false, true])('appCached defense in depth (authoritative=%s)', (authoritative) => {
  it.each([
    { $ne: null }, { $regex: '.*' }, {}, ['allowed'], [], 1, true, null, undefined, '', ' \t\n',
  ])('fails closed for invalid runtime key %j without an app lookup', async (key) => {
    expect(await appCached(key as never, authoritative)).toBeNull();
    expect(appRead).not.toHaveBeenCalled();
  });
  it('preserves the exact non-empty key in direct lookups', async () => {
    expect((await appCached(' allowed ', authoritative))?.key).toBe(' allowed ');
    expect(appRead).toHaveBeenCalledExactlyOnceWith({ key: ' allowed ' });
  });
});

describe('single access-check literal app keys', () => {
  it.each([
    { $ne: null }, { $regex: '.*' }, {}, ['allowed'], [], 1, true, null, '', ' \t\n',
  ])('rejects non-string or empty JSON app %j before authorization reads or provisioning', async (app) => {
    const res = await check().send({ app });
    expect(res.status).toBe(400);
    expectNoAuthorizationWork();
  });
  it.each(['app[$ne]=denied', 'app[$regex]=.*', 'app[]=allowed', 'app=allowed&app=denied'])('rejects structured form app %s before authorization reads or provisioning', async (body) => {
    const res = await check().type('form').send(body);
    expect(res.status).toBe(400);
    expectNoAuthorizationWork();
  });
  it('rejects a missing app', async () => {
    expect((await check().send({})).status).toBe(400);
    expectNoAuthorizationWork();
  });
  it.each([
    ['allowed', true], ['denied', false], ['missing', false], [' allowed ', false],
    ['{$ne:null}', false], ['$regex', false], ['1', false],
  ])('checks the literal string %j without trimming or coercion', async (app, allowed) => {
    const res = await check().send({ app });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ subject: 'subject', app, allowed });
    expect(appRead).toHaveBeenCalledExactlyOnceWith({ key: app });
    expect(h.createUser).not.toHaveBeenCalled();
  });
  it('preserves an ordinary form string', async () => {
    const res = await check().type('form').send({ app: 'allowed' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ subject: 'subject', app: 'allowed', allowed: true });
  });
  it('preserves unauthenticated rejection', async () => {
    expect((await request(api).post('/api/access/check').send({ app: 'allowed' })).status).toBe(401);
    expectNoAuthorizationWork();
  });
});
