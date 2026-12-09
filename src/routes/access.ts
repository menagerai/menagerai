import { NextFunction, Request, Response, Router } from 'express';
import { accessRateLimit } from '../middleware/rate-limit';
import { col } from '../db';
import { decide, decideFrom } from '../decide';
import { getIdentityProvider } from '../idp';
import { authReadCache } from '../auth-read-cache';

export const accessRouter = Router();

// Small cache so repeated checks for the same token don't hit Logto each time.
const TOKEN_TTL = 60_000;
const tokenCache = authReadCache<string, string | null>(TOKEN_TTL, 1000, value => value !== null);

function bearer(req: Request): string | null {
  const h = req.get('authorization') || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}

async function subjectFromToken(token: string): Promise<string | null> {
  return tokenCache.read(token, async () => {
    const sub = (await getIdentityProvider()?.userinfo(token))?.sub;
    return typeof sub === 'string' && sub ? sub : null;
  });
}

// Coarse, gate-level access check: may this subject reach the app at all? The
// ACP does not model in-app roles, so there is nothing finer to report than
// allow/deny — any finer authorization is the app's own concern.
async function checkOne(sub: string, appKey: string) {
  const user = await col.users.findOne({ logto_user_id: sub });
  const d = await decide(user, appKey);
  return { app: appKey, allowed: d.allowed };
}

// Resolve authentication before quota attribution; rotating credentials for the
// same verified subject must not create fresh request budgets.
async function requireSubject(req: Request, res: Response, next: NextFunction) {
  const token = bearer(req);
  if (!token) return res.status(401).json({ error: 'unauthenticated' });
  const sub = await subjectFromToken(token);
  if (!sub) return res.status(401).json({ error: 'invalid_token' });
  res.locals.accessSubject = sub;
  next();
}

// User-token mode: subject = the token's sub. See authorization-semantics §2.
accessRouter.post('/api/access/check', requireSubject, accessRateLimit, async (req, res) => {
  const sub = res.locals.accessSubject as string;
  const { app } = req.body || {};
  if (typeof app !== 'string' || !app.trim()) return res.status(400).json({ error: 'app must be a non-empty string' });
  const result = await checkOne(sub, app);
  res.json({ subject: sub, ...result });
});

accessRouter.post('/api/access/batch-check', (req, res, next) => {
  if (!bearer(req)) return res.status(401).json({ error: 'unauthenticated' });
  const apps: unknown = req.body?.apps;
  if (!Array.isArray(apps) || apps.length > 200 || apps.some(a => typeof a !== 'string' || !a.trim())) {
    return res.status(400).json({ error: 'apps must be an array of at most 200 non-empty strings' });
  }
  next();
}, requireSubject, accessRateLimit, async (req, res) => {
  const apps = req.body.apps as string[];
  const sub = res.locals.accessSubject as string;
  if (!apps.length) return res.json({ subject: sub, results: [] });
  const keys = [...new Set(apps as string[])];
  const [user, appDocs] = await Promise.all([
    col.users.findOne({ logto_user_id: sub }),
    col.apps.find({ key: { $in: keys } }).toArray(),
  ]);
  const roles = user?.status === 'active'
    ? await col.roles.find({ key: { $in: user.roles || [] } }).toArray() : [];
  const byKey = new Map(appDocs.map(app => [app.key, app]));
  const results = (apps as string[]).map(app => ({ app, allowed: decideFrom(user, byKey.get(app) || null, roles).allowed }));
  res.json({ subject: sub, results });
});

// M2M resolve mode is not enabled in this milestone (no app uses it yet — the
// only integration is via the gateway). Implementing it requires
// verifying M2M tokens and a trusted-client allowlist; deferred deliberately.
accessRouter.post('/api/access/resolve', (_req, res) => {
  res.status(501).json({ error: 'not_implemented', detail: 'M2M resolve is not enabled yet.' });
});
