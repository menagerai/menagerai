import { NextFunction, Request, Response } from 'express';
import { userCached } from '../decide';
import { getSessionId, resolveSession } from '../sessions';
import { User } from '../types';
import { isNavigation } from '../gateway-logic';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: User | null;
      sessionId?: string;
      sessionRevoked?: boolean;
    }
  }
}

// Resolves the session cookie → ACP user, attaching req.user (or null). Never
// blocks; route guards decide what to do when there is no user.
export async function loadUser(req: Request, _res: Response, next: NextFunction): Promise<void> {
  req.user = null;
  const sid = getSessionId(req);
  if (!sid) return next();
  const result = await resolveSession(sid, { ip: req.ip, ua: req.get('user-agent') });
  req.sessionRevoked = result.status === 'revoked';
  if (!result.session) return next();
  const user = await userCached(result.session.user_id, true);
  if (user && user.status === 'active') {
    req.user = user;
    req.sessionId = sid;
  }
  next();
}

function wantsHtml(req: Request): boolean {
  return isNavigation(req.get('sec-fetch-mode'), req.get('accept'));
}

export function requireSession(req: Request, res: Response, next: NextFunction): void {
  if (req.user) return next();
  if (wantsHtml(req)) {
    const next_ = encodeURIComponent(req.originalUrl);
    const force = req.sessionRevoked ? '&force=1' : '';
    res.redirect(`/login?next=${next_}${force}`);
  } else {
    res.status(401).json({ error: 'unauthenticated', login_url: '/login' });
  }
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (req.user && req.user.roles?.includes('system_admin')) return next();
  if (!req.user) return requireSession(req, res, next);
  res.status(403).send('Forbidden: system_admin role required.');
}
