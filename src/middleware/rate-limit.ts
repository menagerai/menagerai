import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { isIPv4 } from 'node:net';
import { config } from '../config';

// Process-local admission limits, not fleet-wide quotas. Keys are verified
// identities, never client-controlled forwarding headers or rotating tokens.
export const accessRateLimit = rateLimit({
  windowMs: config.rateLimit.windowMs,
  limit: config.rateLimit.accessMax,
  standardHeaders: 'draft-8', legacyHeaders: false,
  identifier: 'access',
  keyGenerator: (_req, res) => {
    const subject = res.locals.accessSubject;
    if (typeof subject !== 'string' || !subject) throw new Error('Access limiter requires an authenticated subject');
    return subject;
  },
  message: { error: 'rate_limited' },
});

// The public demo picker has no authenticated identity. Use the actual socket
// peer, not spoofable forwarding headers; reverse-proxy visitors share a budget.
export const demoLoginRateLimit = rateLimit({
  windowMs: config.rateLimit.windowMs,
  limit: config.rateLimit.demoLoginMax,
  standardHeaders: 'draft-8', legacyHeaders: false,
  identifier: 'demo-login',
  keyGenerator: (req) => {
    const peer = req.socket.remoteAddress || 'unknown';
    const address = peer.toLowerCase().startsWith('::ffff:') && isIPv4(peer.slice(7)) ? peer.slice(7) : peer;
    return ipKeyGenerator(address);
  },
  message: { error: 'rate_limited' },
});

export const launcherRateLimit = rateLimit({
  windowMs: config.rateLimit.windowMs,
  limit: config.rateLimit.launcherMax,
  standardHeaders: 'draft-8', legacyHeaders: false,
  identifier: 'launcher',
  keyGenerator: (req) => {
    if (!req.user?._id) throw new Error('Launcher limiter requires an authenticated user');
    return String(req.user._id);
  },
  message: { error: 'rate_limited' },
});
