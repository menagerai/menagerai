import { createHmac, timingSafeEqual } from 'node:crypto';
import { NextFunction, Request, Response } from 'express';

declare global {
  namespace Express {
    interface Request { session?: { csrfToken: string }; }
  }
}

// Request-local session view, not a second session store. The high-entropy,
// authenticated session ID is the key, never the public token. Purpose binding
// prevents exposing the bearer cookie and remains stable across web processes.
export function adminCsrf(req: Request, res: Response, next: NextFunction): void {
  if (!req.sessionId) return next(); // no ambient cookie identity (e.g. injected unit-test user)
  req.session = { csrfToken: createHmac('sha256', req.sessionId).update('menagerai:admin-csrf:v1').digest('hex') };
  res.locals.csrfToken = req.session.csrfToken;
  res.set('Cache-Control', 'no-store');
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  // Only this bounded CSV parser may defer validation until fields exist.
  // A presented header is always checked now; other multipart routes never defer.
  if (req.method === 'POST' && /^\/users\/import\/?$/i.test(req.path) && req.is('multipart/form-data') && req.get('X-CSRF-Token') === undefined) return next();
  validateAdminCsrf(req, res, next);
}

function validCsrfToken(supplied: unknown, expected: string | undefined): boolean {
  return typeof supplied === 'string' && /^[a-f0-9]{64}$/.test(supplied) &&
    typeof expected === 'string' && supplied.length === expected.length &&
    timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

export function validateAdminCsrf(req: Request, res: Response, next: NextFunction): void {
  if (!req.sessionId) return next();
  const supplied = req.get('X-CSRF-Token') ?? req.body?._csrf;
  if (!validCsrfToken(supplied, req.session?.csrfToken)) {
    res.status(403).send('Forbidden: invalid CSRF token.');
    return;
  }
  next();
}
