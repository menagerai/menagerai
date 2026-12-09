import { rateLimit } from 'express-rate-limit';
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
