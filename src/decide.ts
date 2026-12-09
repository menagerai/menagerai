import { ObjectId } from 'mongodb';
import { col } from './db';
import { config } from './config';
import { AppDoc, Decision, Role, User } from './types';
import { authReadCache } from './auth-read-cache';

/**
 * The single authorization decision — PURE and total. All callers funnel here.
 * Access is BINARY: this is only coarse, gate-level control (may the user reach
 * the app at all). Any finer-grained authorization is the app's own concern,
 * decided inside the app from the forwarded identity. Precedence
 * (see design/authorization-semantics.md §1):
 *   1. status gate  2. user deny  3. user allow  4. role allow  5. default deny
 *
 * `app` is the resolved app doc (or null = unknown); `roleDocs` are the user's
 * organizational roles. No IO, so it is exhaustively unit-testable.
 */
export function decideFrom(user: User | null, app: AppDoc | null, roleDocs: Role[]): Decision {
  if (!user) return { allowed: false, reason: 'no_user' };
  if (user.status !== 'active') return { allowed: false, reason: 'inactive' };
  if (!app || app.status !== 'active') return { allowed: false, reason: 'unknown_app' };

  const overrides = (user.app_overrides || []).filter((o) => o.app === app.key);

  // 2. user-level deny — kill switch, beats everything below
  if (overrides.some((o) => o.effect === 'deny')) {
    return { allowed: false, reason: 'deny_user' };
  }

  // 3. user-level allow — one-off escape hatch
  if (overrides.some((o) => o.effect === 'allow')) {
    return { allowed: true, reason: 'allow_user' };
  }

  // 4. role-level allow — the normal path (grants are allow-only)
  for (const r of roleDocs) {
    if ((r.grants || []).some((g) => g.app === app.key)) {
      return { allowed: true, reason: 'allow_role' };
    }
  }

  // 5. default deny
  return { allowed: false, reason: 'no_grant' };
}

// IO wrapper for access checks. Fetch independent authoritative app/role reads
// in parallel. The gateway supplies its already-resolved app to decideCached.
export async function decide(user: User | null, appKey: string): Promise<Decision> {
  if (!user || user.status !== 'active') return decideFrom(user, null, []);
  const [app, roleDocs] = await Promise.all([
    appCached(appKey, true),
    freshRoles(user),
  ]);
  return decideFrom(user, app, roleDocs);
}

// Optional process-local caches remain available to non-enforcement consumers.
// Enforcement callers explicitly use authoritative reads below, since a local
// eviction alone cannot invalidate a separate web/verifier process.
const appCache = authReadCache<string, AppDoc | null>(config.appCacheTtlMs);

// There is no shared transactional cache revision in the collection contract.
// Enforcement therefore shares only overlapping authoritative reads (TTL=0),
// never trusting a process-local TTL across requests. This works for SQLite and
// Mongo, including edits made by the separate web/verifier processes. Reads
// already in flight can linearize before a concurrent mutation; later waves
// always hit the store. Bounded pending maps do not require an external service.
const freshAppCache = authReadCache<string, AppDoc | null>(0);
const freshUserCache = authReadCache<string, User | null>(0);
const freshRoleCache = authReadCache<string, Role[]>(0);
function freshRoles(user: User): Promise<Role[]> {
  const keys = [...new Set(user.roles || [])].sort();
  return freshRoleCache.read(JSON.stringify(keys), () => col.roles.find({ key: { $in: keys } }).toArray());
}

export async function appCached(appKey: string, authoritative = false): Promise<AppDoc | null> {
  // Runtime callers must not turn an app identifier into a store query operator.
  if (typeof appKey !== 'string' || !appKey.trim()) return null;
  return (authoritative ? freshAppCache : appCache).read(appKey, () => col.apps.findOne({ key: appKey }));
}

// Optional user micro-cache. loadUser uses the authoritative wave-only variant,
// so a remote account disable or role rename cannot hide behind a local TTL.
const userCache = authReadCache<string, User | null>(config.userCacheTtlMs);

export async function userCached(userId: ObjectId, authoritative = false): Promise<User | null> {
  const key = String(userId);
  return (authoritative ? freshUserCache : userCache).read(key, () => col.users.findOne({ _id: userId }));
}

// Optional decision cache; gateway enforcement supplies an authoritative app.
const cache = authReadCache<string, Decision>(config.decisionCacheTtlMs);

function cacheKey(userId: string, appKey: string): string {
  return `${userId}::${appKey}`;
}

// Supplying the resolved app opts into fresh role reads and pure evaluation.
// The legacy local-cache mode is not used by enforcement routes.
export async function decideCached(user: User, appKey: string, authoritativeApp?: AppDoc): Promise<Decision> {
  if (authoritativeApp) {
    const roles = user.status === 'active' ? await freshRoles(user) : [];
    return decideFrom(user, authoritativeApp, roles);
  }
  const key = cacheKey(String(user._id), appKey);
  return cache.read(key, () => decide(user, appKey));
}

// Proactive eviction on offboarding / grant changes so it is instant rather
// than waiting out the TTL. Also drops the user's cached doc so a status/role
// change takes effect on the very next request.
export function evictUser(userId: string): void {
  const prefix = `${userId}::`;
  cache.deleteWhere((key) => key.startsWith(prefix));
  userCache.delete(userId);
  freshUserCache.delete(userId);
}

// App metadata does not invalidate other apps, users, or role-derived decisions.
export function evictApp(appKey: string, decisions = true): void {
  appCache.delete(appKey);
  freshAppCache.delete(appKey);
  if (decisions) cache.deleteWhere(key => key.endsWith(`::${appKey}`));
}

export function evictRoles(): void {
  cache.clear();
  freshRoleCache.clear();
}

// Cascades rewrite user references too, so global invalidation includes users.
export function evictAll(): void {
  cache.clear();
  appCache.clear();
  userCache.clear();
  freshAppCache.clear();
  freshUserCache.clear();
  freshRoleCache.clear();
}
