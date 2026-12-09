import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

// No cookie on these requests, so loadUser short-circuits and the verify handler
// 404s on a non-/apps path before touching the DB — but the routers imported by
// buildPublicApp still need these IO modules stubbed so import/mount is inert.
vi.mock('../src/db', () => ({ col: {} }));
const h = vi.hoisted(() => ({ getSessionId: vi.fn(() => 'cookie'), touchSession: vi.fn(async () => ({ status: 'missing', session: null })), appCached: vi.fn() }));
vi.mock('../src/sessions', () => ({ getSessionId: h.getSessionId, resolveSession: h.touchSession, sessionIsRevoked: async () => false, destroyUserSessions: vi.fn() }));
vi.mock('../src/decide', () => ({ appCached: h.appCached, decideFrom: vi.fn(), decide: vi.fn(), decideCached: vi.fn(), evictUser: vi.fn(), evictAll: vi.fn() }));
vi.mock('../src/usage', () => ({ recordUsage: vi.fn() }));
vi.mock('../src/idp', () => ({ getIdentityProvider: () => null, generators: {}, resetProvider: vi.fn() }));
vi.mock('../src/audit', () => ({ audit: vi.fn() }));

import { buildGatewayApp, buildPublicApp } from '../src/app';

// A passing preflight → the app routes normally (no config screen). buildPublicApp
// now requires this; the config-error path is covered in startup-checks.test.ts.
const okStartup = { ok: true as const, problems: [], checkedAt: new Date() };

// A bare GET /gateway/verify (no X-Forwarded-Uri) resolves to a non-/apps path, so
// the gateway router answers "Unknown path." (404) when it is mounted. When it is
// NOT mounted, the request falls through to the global "Not found" 404 — that
// difference is exactly what proves whether verify is being served.
function verify(app: ReturnType<typeof buildGatewayApp>) {
  return request(app).get('/gateway/verify');
}

describe('gateway listener wiring', () => {
  it.each(['internal', 'public'])('%s public and inactive app checks never resolve a presented session', async listener => {
    h.getSessionId.mockClear();
    h.touchSession.mockClear();
    h.appCached.mockResolvedValue({ key: 'demo', status: 'active', public_paths: [{ method: 'GET', pattern: '/healthz' }] });
    const app = listener === 'internal' ? buildGatewayApp() : buildPublicApp({ mountGateway: true, startup: okStartup });
    const res = await request(app).get('/gateway/verify').set('X-Forwarded-Uri', '/apps/demo/healthz');
    expect(res.status).toBe(200);
    expect(h.getSessionId).not.toHaveBeenCalled();
    h.appCached.mockResolvedValue({ key: 'demo', status: 'disabled', public_paths: [{ method: 'GET', pattern: '/healthz' }] });
    expect((await request(app).get('/gateway/verify').set('X-Forwarded-Uri', '/apps/demo/healthz')).status).toBe(404);
    expect(h.touchSession).not.toHaveBeenCalled();
  });
  it('protected requests still resolve the session', async () => {
    h.touchSession.mockClear();
    h.appCached.mockResolvedValue({ key: 'demo', status: 'active', public_paths: [] });
    const res = await request(buildGatewayApp()).get('/gateway/verify').set('X-Forwarded-Uri', '/apps/demo/private');
    expect(res.status).toBe(401);
    expect(h.touchSession).toHaveBeenCalledTimes(1);
  });
  it('the internal gateway app serves /gateway/verify', async () => {
    const res = await verify(buildGatewayApp());
    expect(res.status).toBe(404);
    expect(res.text).toBe('Unknown path.'); // handled by the gateway router
  });

  it('the public app serves /gateway/verify when mountGateway is true', async () => {
    const res = await verify(buildPublicApp({ mountGateway: true, startup: okStartup }));
    expect(res.status).toBe(404);
    expect(res.text).toBe('Unknown path.'); // gateway router mounted
  });

  it('the public app does NOT serve /gateway/verify when mountGateway is false', async () => {
    const res = await verify(buildPublicApp({ mountGateway: false, startup: okStartup }));
    expect(res.status).toBe(404);
    expect(res.text).toBe('Not found'); // global catch-all — verify is unreachable here
  });
});
