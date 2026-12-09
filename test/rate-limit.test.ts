import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ apps: vi.fn(), appOne: vi.fn(), roles: vi.fn(), users: vi.fn(), sessions: vi.fn(), info: vi.fn() }));
function cursor(rows: unknown[]) { return { sort: () => cursor(rows), toArray: async () => rows }; }
vi.mock('../src/db', () => ({ col: {
  apps: { find: h.apps, findOne: h.appOne },
  roles: { find: h.roles }, users: { findOne: h.users }, sessions: { find: h.sessions },
} }));
vi.mock('../src/idp', () => ({ getIdentityProvider: () => ({ userinfo: h.info }) }));
vi.mock('../src/services/app-groups', () => ({ listGroups: async () => [] }));
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks();
  vi.stubEnv('LAUNCHER_RATE_LIMIT_MAX', '2'); vi.stubEnv('ACCESS_RATE_LIMIT_MAX', '2');
  vi.stubEnv('RATE_LIMIT_WINDOW_MS', '60000');
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-09T04:00:00Z'));
  h.sessions.mockReturnValue(cursor([]));
  h.appOne.mockResolvedValue({ key: 'sample', status: 'active' });
  h.apps.mockReturnValue(cursor([{ key: 'sample', name: 'Sample', status: 'active' }]));
  h.roles.mockReturnValue(cursor([{ key: 'staff', grants: [{ app: 'sample' }] }]));
  h.users.mockImplementation(async ({ logto_user_id: sub }) => ({ _id: sub, status: 'active', roles: ['staff'] }));
  h.info.mockImplementation(async (token: string) => token === 'invalid' ? null : { sub: token.startsWith('two') ? 'two' : 'one' });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
async function portal() {
  const { portalRouter } = await import('../src/routes/portal');
  const app = express();
  // Synthetic authenticated identity injection; not a production header mechanism.
  app.use((req, res, next) => { const id = req.get('x-test-user'); req.user = id ? { _id: id, status: 'active', roles: ['staff'] } as never : null; res.render = ((_view: string, model: unknown) => res.json(model)) as never; next(); });
  app.use(portalRouter); return app;
}
it.each(['ACCESS_RATE_LIMIT_MAX', 'LAUNCHER_RATE_LIMIT_MAX', 'RATE_LIMIT_WINDOW_MS', 'DEMO_LOGIN_RATE_LIMIT_MAX'])('rejects invalid admission configuration for %s', async (name) => {
  for (const value of ['0', '-1', '1.5', '1000000000000']) {
    vi.resetModules(); vi.stubEnv(name, value);
    await expect(import('../src/config')).rejects.toThrow(name);
  }
});

it('rejects a non-string provider subject without caching it or reading policy', async () => {
  const { accessRouter } = await import('../src/routes/access');
  const app = express(); app.use(express.json()); app.use(accessRouter);
  h.info.mockResolvedValueOnce({ sub: { $ne: null } }).mockResolvedValue({ sub: 'one' });
  const check = () => request(app).post('/api/access/check').set('Authorization', 'Bearer malformed-subject').send({ app: 'sample' });
  expect((await check()).status).toBe(401); expect(h.users).not.toHaveBeenCalled();
  expect((await check()).status).toBe(200); expect(h.info).toHaveBeenCalledTimes(2);
});

it('shares the access budget across tokens and endpoints before policy database work', async () => {
  const { accessRouter } = await import('../src/routes/access');
  const app = express(); app.use(express.json()); app.use(accessRouter);
  const single = (token: string) => request(app).post('/api/access/check').set('Authorization', 'Bearer ' + token).send({ app: 'sample' });
  const batch = (token: string) => request(app).post('/api/access/batch-check').set('Authorization', 'Bearer ' + token).send({ apps: ['sample'] });
  expect((await single('one-a')).status).toBe(200);
  expect((await batch('one-b')).status).toBe(200);
  expect(h.users).toHaveBeenCalledTimes(2);
  const policyReads = [h.apps, h.appOne, h.roles].map(mock => mock.mock.calls.length);
  const denied = await single('one-c');
  expect(denied.status).toBe(429); expect(Number(denied.headers['retry-after'])).toBeGreaterThan(0);
  expect(h.users).toHaveBeenCalledTimes(2);
  expect([h.apps, h.appOne, h.roles].map(mock => mock.mock.calls.length)).toEqual(policyReads);
  expect((await batch('two-a')).status).toBe(200);
  expect((await single('invalid')).status).toBe(401);
  expect((await request(app).post('/api/access/check').send({ app: 'sample' })).status).toBe(401);
});

it('bounds authenticated launcher work per identity, not spoofed forwarded IP, and recovers after its window', async () => {
  const app = await portal();
  const get = (id: string, ip = '192.0.2.1') => request(app).get('/').set('x-test-user', id).set('X-Forwarded-For', ip);
  expect((await get('one')).status).toBe(200); expect((await get('one')).status).toBe(200);
  const reads = h.apps.mock.calls.length;
  const denied = await get('one', '198.51.100.1');
  expect(denied.status).toBe(429); expect(Number(denied.headers['retry-after'])).toBeGreaterThan(0);
  expect(denied.headers['ratelimit-policy']).toBeDefined(); expect(h.apps).toHaveBeenCalledTimes(reads);
  expect((await request(app).get('/profile').set('x-test-user', 'one')).status).toBe(429);
  expect(h.sessions).not.toHaveBeenCalled();
  expect((await get('two')).status).toBe(200);
  vi.setSystemTime(Date.now() + 60001);
  expect((await get('one')).status).toBe(200);
  expect((await request(app).get('/')).status).toBe(401);
});
