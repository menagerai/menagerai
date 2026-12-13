import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ apps: vi.fn(), appOne: vi.fn(), roles: vi.fn(), users: vi.fn(), sessions: vi.fn(), info: vi.fn() }));
function cursor(rows: unknown[]) { return { sort: () => cursor(rows), toArray: async () => rows }; }
vi.mock('../src/db', () => ({ col: {
  apps: { find: h.apps, findOne: h.appOne },
  roles: { find: h.roles }, users: { findOne: h.users }, sessions: { find: h.sessions },
} }));
vi.mock('../src/idp', () => ({ getIdentityProvider: () => ({ userinfo: h.info }) }));
vi.mock('../src/services/app-groups', () => ({ listGroups: async () => [] }));
const k = vi.hoisted(() => ({ findKey: vi.fn() }));
vi.mock('../src/services/apiKeys', async (orig) => ({ ...(await orig<object>()), findLiveKeyByHash: k.findKey, touchLastUsed: vi.fn(async () => {}) }));
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks();
  vi.stubEnv('LAUNCHER_RATE_LIMIT_MAX', '2'); vi.stubEnv('ACCESS_RATE_LIMIT_MAX', '2');
  vi.stubEnv('RATE_LIMIT_WINDOW_MS', '60000');
  vi.stubEnv('ADMIN_RATE_LIMIT_MAX', '2'); vi.stubEnv('SIGN_IN_RATE_LIMIT_MAX', '2');
  vi.stubEnv('API_RATE_LIMIT_MAX', '2'); vi.stubEnv('API_AUTH_FAILURE_RATE_LIMIT_MAX', '2');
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
it.each(['ACCESS_RATE_LIMIT_MAX', 'LAUNCHER_RATE_LIMIT_MAX', 'RATE_LIMIT_WINDOW_MS', 'DEMO_LOGIN_RATE_LIMIT_MAX',
  'ADMIN_RATE_LIMIT_MAX', 'SIGN_IN_RATE_LIMIT_MAX', 'API_RATE_LIMIT_MAX', 'API_AUTH_FAILURE_RATE_LIMIT_MAX'])('rejects invalid admission configuration for %s', async (name) => {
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

it('bounds admin UI work per admin user, before route handlers run', async () => {
  const { adminRouter } = await import('../src/routes/admin');
  const app = express();
  app.use((req, _res, next) => { const id = req.get('x-test-user'); req.user = { _id: id, status: 'active', roles: ['system_admin'] } as never; next(); });
  app.use('/admin', adminRouter);
  const get = (id: string) => request(app).get('/admin/openapi.json').set('x-test-user', id);
  expect((await get('one')).status).toBe(200); expect((await get('one')).status).toBe(200);
  const denied = await get('one');
  expect(denied.status).toBe(429); expect(Number(denied.headers['retry-after'])).toBeGreaterThan(0);
  expect((await get('two')).status).toBe(200);
  vi.setSystemTime(Date.now() + 60001);
  expect((await get('one')).status).toBe(200);
});

// Mirrors the production apps: the loopback test client stands in for Traefik.
async function behindProxy() {
  const { config } = await import('../src/config');
  const app = express(); app.set('trust proxy', config.trustedProxies); return app;
}

it('bounds OIDC sign-in routes per real client, ignoring client-written forwarding entries, without limiting other paths', async () => {
  const { authRouter } = await import('../src/routes/auth');
  const app = await behindProxy();
  app.use(authRouter); app.get('/other', (_req, res) => res.sendStatus(204));
  const from = (xff: string, path = '/login') => request(app).get(path).set('X-Forwarded-For', xff);
  expect((await from('192.0.2.1')).status).not.toBe(429);
  expect((await from('203.0.113.1, 192.0.2.1', '/callback')).status).not.toBe(429);
  expect((await from('203.0.113.2, 192.0.2.1')).status).toBe(429); // rotating the client-written part doesn't help
  expect((await from('192.0.2.1', '/logout')).status).toBe(429);
  expect((await from('198.51.100.7')).status).not.toBe(429); // another client has its own budget
  expect((await from('192.0.2.1', '/other')).status).toBe(204);
});

describe('programmatic admin API', () => {
  const owner = { _id: 'owner', status: 'active', roles: ['system_admin'] };
  async function api() {
    const { buildApiRouter } = await import('../src/api/mount');
    const app = await behindProxy();
    app.use('/api/admin', buildApiRouter());
    app.use((_req, res) => res.sendStatus(204)); // past the router = authenticated and admitted
    return app;
  }
  const call = (app: express.Express, key: string, client = '192.0.2.1') =>
    request(app).get('/api/admin/__probe').set('Authorization', 'Bearer ' + key).set('X-Forwarded-For', client);
  beforeEach(() => {
    h.users.mockResolvedValue(owner);
    k.findKey.mockImplementation(async (hash: string) => {
      const { hashSecret } = await import('../src/services/apiKeys');
      for (const id of ['good-a', 'good-b']) if (hash === hashSecret(id)) return { _id: id, user_id: 'owner', name: id, last_used_at: new Date() };
      return null;
    });
  });

  it('counts only failed authentications against the pre-auth peer budget, before any key lookup', async () => {
    const app = await api();
    for (let i = 0; i < 3; i++) expect((await call(app, i < 2 ? 'good-a' : 'good-b')).status).toBe(204);
    expect((await call(app, 'bad-1')).status).toBe(401);
    expect((await request(app).get('/api/admin/__probe').set('X-Forwarded-For', '192.0.2.1')).status).toBe(401); // no key at all
    const lookups = k.findKey.mock.calls.length;
    const denied = await call(app, 'bad-2');
    expect(denied.status).toBe(429); expect(denied.body).toEqual({ error: 'rate_limited' });
    expect(k.findKey).toHaveBeenCalledTimes(lookups);
  });

  it('keeps failure budgets per real client, so one client\'s bad keys never block another', async () => {
    const app = await api();
    for (const key of ['bad-1', 'bad-2']) expect((await call(app, key, '203.0.113.9')).status).toBe(401);
    expect((await call(app, 'bad-3', '203.0.113.9')).status).toBe(429);
    expect((await call(app, 'bad-3', '198.51.100.1, 203.0.113.9')).status).toBe(429); // spoofed prefix doesn't reset it
    expect((await call(app, 'bad-4', '198.51.100.1')).status).toBe(401);
    expect((await call(app, 'good-a', '198.51.100.1')).status).toBe(204);
  });

  it('lets a recently authenticated key through an exhausted failure budget, but not an unseen key', async () => {
    const app = await api();
    expect((await call(app, 'good-a')).status).toBe(204);
    for (const key of ['bad-1', 'bad-2']) expect((await call(app, key)).status).toBe(401);
    expect((await call(app, 'bad-3')).status).toBe(429);
    expect((await call(app, 'good-a')).status).toBe(204); // known-good: still authenticated, not throttled
    expect((await call(app, 'good-b')).status).toBe(429); // never seen by this process yet
  });

  it('forgets a known-good key as soon as it fails authentication (e.g. revoked)', async () => {
    const app = await api();
    expect((await call(app, 'good-a')).status).toBe(204);
    for (const key of ['bad-1', 'bad-2']) expect((await call(app, key)).status).toBe(401);
    k.findKey.mockResolvedValue(null); // good-a revoked
    expect((await call(app, 'good-a')).status).toBe(401);
    expect((await call(app, 'good-a')).status).toBe(429);
  });

  it('bounds authenticated API work per key, not per owner or peer', async () => {
    const app = await api();
    expect((await call(app, 'good-a')).status).toBe(204); expect((await call(app, 'good-a')).status).toBe(204);
    expect((await call(app, 'good-a')).status).toBe(429);
    expect((await call(app, 'good-b')).status).toBe(204);
  });
});
