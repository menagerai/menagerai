import { NextFunction, Request, Response } from 'express';
import { ObjectId } from 'mongodb';
import { col } from '../db';
import { ApiKey } from '../types';
import { runWithAuditContext } from '../audit-context';
import { ttlCache } from '../ttl-cache';
import { findLiveKeyByHash, hashSecret, LAST_USED_INTERVAL_MS, touchLastUsed } from '../services/apiKeys';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      apiKey?: ApiKey | null;
    }
  }
}

// Pull the presented secret from either `Authorization: Bearer dvk_…` or the
// `X-API-Key` header.
function presentedSecret(req: Request): string | null {
  const auth = req.get('authorization') || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim() || null;
  const x = req.get('x-api-key');
  return x ? x.trim() : null;
}

// Hashes of keys this process authenticated recently. Lets them bypass the
// pre-auth failure budget (see apiAuthFailureRateLimit); it never skips
// authentication itself. A key is dropped the moment it fails (revoked, owner
// demoted), so a stale entry can bypass the budget at most once.
const RECENT_KEY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const recentKeys = ttlCache<string, true>(RECENT_KEY_TTL_MS, 10_000);

export function isRecentlyAuthenticatedKey(req: Request): boolean {
  const secret = presentedSecret(req);
  return secret !== null && recentKeys.get(hashSecret(secret)) === true;
}

// Authenticate a programmatic admin request by API key. On success it sets
// `req.user` to the key's owner so every downstream service, audit entry and
// authorization check behaves exactly as for a logged-in admin. The owner's
// admin standing is re-checked on every call, so revoking the system_admin role
// or disabling the account immediately disables all of that admin's keys.
export async function requireApiKey(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const secret = presentedSecret(req);
    if (!secret) {
      res.status(401).json({ error: 'missing_api_key', detail: 'Provide an API key via "Authorization: Bearer <key>" or the X-API-Key header.' });
      return;
    }
    const hash = hashSecret(secret);
    const key = await findLiveKeyByHash(hash);
    if (!key) {
      recentKeys.delete(hash);
      res.status(401).json({ error: 'invalid_api_key' });
      return;
    }
    const owner = await col.users.findOne({ _id: key.user_id });
    if (!owner || owner.status !== 'active' || !owner.roles?.includes('system_admin')) {
      recentKeys.delete(hash);
      res.status(403).json({ error: 'key_owner_not_admin', detail: 'The key owner is no longer an active system_admin.' });
      return;
    }
    req.user = owner;
    req.apiKey = key;
    recentKeys.set(hash, true);
    // Best-effort, throttled usage stamp — never blocks the request.
    const now = new Date();
    if (!key.last_used_at || now.getTime() - key.last_used_at.getTime() > LAST_USED_INTERVAL_MS) {
      touchLastUsed(key._id as ObjectId, now).catch((err) => console.error('api key touch failed', err));
    }
    // Run the rest of the request inside an audit context so every audit() the
    // downstream services write is stamped as an API action, attributed to this key.
    runWithAuditContext({ via: 'api', apiKeyId: String(key._id), apiKeyName: key.name }, () => next());
  } catch (err) {
    console.error('api key auth error', err);
    res.status(500).json({ error: 'internal_error' });
  }
}
