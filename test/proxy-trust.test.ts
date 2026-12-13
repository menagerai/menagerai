import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// How both real apps resolve req.ip (session IPs, rate-limit keys) from the
// forwarded chain. supertest connects over loopback, so the test client plays
// the role of the reverse proxy (Traefik) the app sits behind.
const h = vi.hoisted(() => ({ resolveSession: vi.fn(async () => ({ status: 'missing', session: null })) }));
vi.mock('../src/db', () => ({ col: {} }));
vi.mock('../src/sessions', () => ({ getSessionId: () => 'cookie', resolveSession: h.resolveSession, sessionIsRevoked: async () => false, destroyUserSessions: vi.fn() }));
vi.mock('../src/decide', () => ({ appCached: vi.fn(async () => ({ key: 'demo', status: 'active', public_paths: [] })), decideFrom: vi.fn(), decide: vi.fn(), decideCached: vi.fn(), evictUser: vi.fn(), evictAll: vi.fn() }));
vi.mock('../src/usage', () => ({ recordUsage: vi.fn() }));
vi.mock('../src/idp', () => ({ getIdentityProvider: () => null, generators: {}, resetProvider: vi.fn() }));
vi.mock('../src/audit', () => ({ audit: vi.fn() }));

const CLIENT = '198.51.100.7';
const CLOUDFLARE_EDGE = '173.245.48.1'; // inside Cloudflare's published 173.245.48.0/20
const okStartup = { ok: true as const, problems: [], checkedAt: new Date() };

beforeEach(() => { vi.resetModules(); h.resolveSession.mockClear(); });
afterEach(() => vi.unstubAllEnvs());

async function apps() {
  const { buildGatewayApp, buildPublicApp } = await import('../src/app');
  return { gateway: buildGatewayApp(), public: buildPublicApp({ mountGateway: false, startup: okStartup }) };
}

// The gateway resolves sessions only for protected app paths (ForwardAuth verify).
async function resolvedIp(app: Parameters<typeof request>[0], xff: string): Promise<string> {
  h.resolveSession.mockClear();
  await request(app).get('/gateway/verify').set('X-Forwarded-Uri', '/apps/demo/private').set('X-Forwarded-For', xff);
  return (h.resolveSession.mock.calls[0] as unknown as [string, { ip: string }])[1].ip;
}

describe.each(['gateway', 'public'] as const)('%s app client IP', (which) => {
  it('takes the address the trusted proxy saw, ignoring entries the client wrote', async () => {
    const app = (await apps())[which];
    expect(await resolvedIp(app, CLIENT)).toBe(CLIENT);
    expect(await resolvedIp(app, `203.0.113.9, ${CLIENT}`)).toBe(CLIENT);
    expect(await resolvedIp(app, `203.0.113.9, 10.0.0.5, ${CLIENT}`)).toBe(CLIENT);
  });

  it('does not trust Cloudflare by default: an unlisted edge is the client (safe, never spoofable)', async () => {
    const app = (await apps())[which];
    expect(await resolvedIp(app, `203.0.113.9, ${CLIENT}, ${CLOUDFLARE_EDGE}`)).toBe(CLOUDFLARE_EDGE);
  });

  it('sees through listed proxy ranges such as Cloudflare\'s', async () => {
    vi.stubEnv('TRUSTED_PROXIES', 'loopback, linklocal, uniquelocal, 173.245.48.0/20');
    const app = (await apps())[which];
    expect(await resolvedIp(app, `203.0.113.9, ${CLIENT}, ${CLOUDFLARE_EDGE}`)).toBe(CLIENT);
    expect(await resolvedIp(app, CLIENT)).toBe(CLIENT); // direct entrypoints unaffected
  });
});

describe('TRUSTED_PROXIES validation', () => {
  it.each(['true', '2', 'not-an-ip', 'loopback, 300.1.1.1'])('refuses %s at startup instead of trusting everything or guessing', async (value) => {
    vi.stubEnv('TRUSTED_PROXIES', value);
    await expect(apps()).rejects.toThrow();
  });
});
