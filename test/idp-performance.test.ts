import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ discover: vi.fn(), grant: vi.fn(), userinfo: vi.fn() }));
vi.mock('openid-client', () => ({ Issuer: { discover: h.discover } }));
import { createLogtoProvider } from '../src/idp/logto';
import type { ProviderConfig } from '../src/idp/config';
const cfg: ProviderConfig = { endpoint: 'https://identity.example.test', appId: 'test', appSecret: 'synthetic', scopes: 'openid', m2m: { appId: 'test', appSecret: 'synthetic', managementResource: 'https://management.example.test' } };
beforeEach(() => {
  vi.clearAllMocks();
  h.grant.mockResolvedValue({ access_token: 'synthetic', expires_in: 3600 });
  h.discover.mockResolvedValue({ Client: class { grant = h.grant; userinfo = h.userinfo; } });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('IdP operation budgets', () => {
  it('shares management discovery/token acquisition across concurrent requests', async () => {
    const provider = createLogtoProvider(cfg);
    await Promise.all(Array.from({ length: 12 }, (_, i) => provider.provisioning!.setSuspended(String(i), true)));
    expect(h.discover).toHaveBeenCalledTimes(1);
    expect(h.grant).toHaveBeenCalledTimes(1);
  });
  it('aborts a stalled management transport at the total deadline without retrying', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))));
    const provider = createLogtoProvider(cfg);
    const result = provider.provisioning!.setSuspended('test', true);
    const assertion = expect(result).rejects.toThrow(/timeout|deadline|abort/i);
    await vi.advanceTimersByTimeAsync(30_001);
    await assertion;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
