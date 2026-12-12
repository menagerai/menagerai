import type { Request, Response } from 'express';
import { rateLimit, ipKeyGenerator, Options } from 'express-rate-limit';
import { isIPv4 } from 'node:net';
import { config } from '../config';

// Process-local admission limits, not fleet-wide quotas. Keys are verified
// identities, never client-controlled forwarding headers or rotating tokens.
// Every limiter shares the window, headers and 429 body; only its budget, key
// and (optionally) which responses count differ.
function limiter(identifier: string, limit: number, keyGenerator: Options['keyGenerator'], extra: Partial<Options> = {}) {
  return rateLimit({
    windowMs: config.rateLimit.windowMs,
    limit,
    standardHeaders: 'draft-8', legacyHeaders: false,
    identifier,
    keyGenerator,
    message: { error: 'rate_limited' },
    ...extra,
  });
}

// Pre-authentication routes have no verified identity. Use the actual socket
// peer, not spoofable forwarding headers; reverse-proxy visitors share a budget.
function peerKey(req: Request): string {
  const peer = req.socket.remoteAddress || 'unknown';
  const address = peer.toLowerCase().startsWith('::ffff:') && isIPv4(peer.slice(7)) ? peer.slice(7) : peer;
  return ipKeyGenerator(address);
}

function userKey(name: string) {
  return (req: Request): string => {
    if (!req.user?._id) throw new Error(`${name} limiter requires an authenticated user`);
    return String(req.user._id);
  };
}

export const accessRateLimit = limiter('access', config.rateLimit.accessMax, (_req: Request, res: Response) => {
  const subject = res.locals.accessSubject;
  if (typeof subject !== 'string' || !subject) throw new Error('Access limiter requires an authenticated subject');
  return subject;
});

export const demoLoginRateLimit = limiter('demo-login', config.rateLimit.demoLoginMax, peerKey);

// OIDC /login, /callback, /logout. Mounted per route: the auth router sits at
// the app root, so a router-wide use() would throttle every page.
export const signInRateLimit = limiter('sign-in', config.rateLimit.signInMax, peerKey);

export const launcherRateLimit = limiter('launcher', config.rateLimit.launcherMax, userKey('Launcher'));

// Admin UI, after requireAdmin: budgeted per admin user.
export const adminRateLimit = limiter('admin', config.rateLimit.adminMax, userKey('Admin'));

// Programmatic API, BEFORE requireApiKey: bounds unauthenticated key lookups per
// peer. Only failed authentications spend this budget (req.apiKey is set only on
// success), so well-behaved clients sharing a proxy are never charged for it.
export const apiAuthFailureRateLimit = limiter('api-auth-failure', config.rateLimit.apiAuthFailureMax, peerKey, {
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req: Request) => Boolean(req.apiKey),
});

// Programmatic API, AFTER requireApiKey: budgeted per key, so one runaway
// integration can't starve the owner's other keys.
export const apiRateLimit = limiter('api', config.rateLimit.apiMax, (req: Request) => {
  if (!req.apiKey?._id) throw new Error('API limiter requires an authenticated key');
  return `key:${String(req.apiKey._id)}`;
});
