import { Client, Issuer } from 'openid-client';
import { config, redirectUri } from '../config';
import { ProviderConfig } from './config';
import { IdentityProvider, Provisioning } from './types';

// Logto — the one predefined IdentityProvider. Holds all Logto-specific shapes
// (the `/oidc` discovery suffix, the ES384 id-token default, the `/oidc/me`
// userinfo endpoint, and the Management API paths) behind the generic interface.
// Built from a resolved ProviderConfig (from the LOGTO_* env vars) — see idp/config.ts.
export function createLogtoProvider(cfg: ProviderConfig): IdentityProvider {
  let cachedClient: Client | null = null;
  let clientLoad: Promise<Client> | null = null;
  let issuerLoad: ReturnType<typeof Issuer.discover> | null = null;
  const discovery = () => {
    if (!issuerLoad) {
      issuerLoad = deadline(Issuer.discover(`${cfg.endpoint}/oidc`)).catch((err) => { issuerLoad = null; throw err; });
    }
    return issuerLoad;
  };
  const timeoutMs = 30_000;
  async function deadline<T>(work: Promise<T>, controller?: AbortController): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { controller?.abort(); reject(new Error('Identity provider deadline exceeded')); }, timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }

  async function oidcClient(): Promise<Client> {
    if (cachedClient) return cachedClient;
    if (clientLoad) return clientLoad;
    clientLoad = deadline((async () => {
      const issuer = await discovery();
      // Register a callback for every portal host (all aliases of this one tenant).
      const redirectUris = Array.from(new Set([redirectUri(), ...config.portalHosts.map((h) => `https://${h}/callback`)]));
      // openid-client expects RS256 by default, but Logto signs with ES384 by
      // default. The per-app alg isn't reliably derivable from discovery, so default
      // to ES384 and allow an explicit override.
      const idTokenAlg = cfg.idTokenAlg || 'ES384';
      cachedClient = new issuer.Client({
        client_id: cfg.appId,
        client_secret: cfg.appSecret,
        redirect_uris: redirectUris,
        response_types: ['code'],
        id_token_signed_response_alg: idTokenAlg,
      });
      return cachedClient;
    })()).finally(() => { clientLoad = null; });
    return clientLoad;
  }

  // Verify a token via the OIDC userinfo endpoint; callers cache it.
  async function userinfo(bearer: string): Promise<{ sub: string; email?: string } | null> {
    try {
      const client = await oidcClient();
      return (await client.userinfo(bearer)) as { sub: string; email?: string };
    } catch {
      return null;
    }
  }

  let provisioning: Provisioning | undefined;
  if (cfg.m2m) {
    const m2m = cfg.m2m;
    let mgmtToken: { value: string; expiresAt: number } | null = null;
    let tokenLoad: Promise<string> | null = null;
    const token = async (): Promise<string> => {
      const now = Date.now();
      if (mgmtToken && mgmtToken.expiresAt - 30_000 > now) return mgmtToken.value;
      if (tokenLoad) return tokenLoad;
      tokenLoad = deadline((async () => {
        const issuer = await discovery();
        const client = new issuer.Client({ client_id: m2m.appId, client_secret: m2m.appSecret });
        const json = await client.grant({ grant_type: 'client_credentials', resource: m2m.managementResource, scope: 'all' });
        mgmtToken = { value: json.access_token!, expiresAt: now + (json.expires_in ?? 3600) * 1000 };
        return mgmtToken.value;
      })()).finally(() => { tokenLoad = null; });
      return tokenLoad;
    };
    const mgmt = async (urlPath: string, init: RequestInit, readJson = false): Promise<any> => {
      const controller = new AbortController();
      return deadline((async () => {
        const t = await token();
        if (controller.signal.aborted) throw new Error('Identity provider deadline exceeded');
        const response = await fetch(`${cfg.endpoint}${urlPath}`, {
          ...init,
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, ...(init.headers || {}) },
        });
        if (!response.ok && !(init.method === 'DELETE' && response.status === 404)) {
          await response.body?.cancel();
          throw new Error(`Identity provider request failed (${response.status})`);
        }
        if (readJson) return response.json();
        await response.body?.cancel();
      })(), controller);
    };
    provisioning = {
      async createUser(input) {
        return mgmt('/api/users', { method: 'POST', body: JSON.stringify({ primaryEmail: input.email, name: input.name }) }, true) as Promise<{ id: string }>;
      },
      async updateUser(id, input) {
        await mgmt(`/api/users/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ name: input.name ?? '' }) });
      },
      async deleteUser(id) {
        await mgmt(`/api/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
      },
      async setSuspended(id, suspended) {
        await mgmt(`/api/users/${encodeURIComponent(id)}/is-suspended`, { method: 'PATCH', body: JSON.stringify({ isSuspended: suspended }) });
      },
    };
  }

  return { name: 'Logto', oidcClient, userinfo, provisioning };
}
