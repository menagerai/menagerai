import express, { Response, Router } from 'express';
import multer from 'multer';
import { ObjectId } from 'mongodb';
import { flash } from '../flash';
import { col } from '../db';
import { decideFrom } from '../decide';
import { requireAdmin } from '../middleware/auth';
import { adminRateLimit } from '../middleware/rate-limit';
import { adminCsrf, validateAdminCsrf } from '../middleware/csrf';
import { config } from '../config';
import { managementConfigured } from '../idp/config';
import { dashboardActivitySnapshot, buildHeatmap, dailyCountsForApp, dailyCountsForUser, heatmapSinceDay, topAppsForUser, topUsersForApp, topAppsByActivity, topUsersByActivity, DASHBOARD_RANK_DAYS, RankBoost } from '../usage';
import { fetchAppLlmDaily, fetchUserLlmDaily, fetchAllAppLlmTotals, fetchAllUserLlmTotals, sumWindow, llmConfigured, llmUserConfigured, LlmDailyRow } from '../llm';
import { decodeCsvBuffer, IMPORT_MAX_BYTES, parseCsvRows, parseRoster } from '../admin-logic';
import { ApiError, NotFoundError } from '../services/errors';
import { isSuperadmin, PROTECTED_ROLE } from '../services/common';
import * as usersSvc from '../services/users';
import { createImportJob, getImportJob, resumeImportJob } from '../services/import-jobs';
import * as rolesSvc from '../services/roles';
import * as appsSvc from '../services/apps';
import * as groupsSvc from '../services/app-groups';
import * as rulesSvc from '../services/emailRules';
import { createApiKey, listApiKeys, maskedDisplay, revokeApiKey } from '../services/apiKeys';
import { buildOpenApiDocument } from '../api/openapi';
import { swaggerAssetsPath, swaggerHtml } from '../api/docs';

// Batch user import accepts a small CSV in memory; cap the size and the
// row count so a stray upload can't exhaust memory or hammer Logto.
const importUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: IMPORT_MAX_BYTES, files: 1, fields: 10, fieldSize: 16 * 1024, parts: 12 } });
const IMPORT_MAX_ROWS = 5000;

export const adminRouter = Router();
adminRouter.use(requireAdmin, adminRateLimit);
adminRouter.use(adminCsrf);

// Expose the active path so the sidebar can highlight the current section
// (read in partials/head via res.locals). The sidebar itself shows for any
// admin (isAdmin), on every page — not just under /admin.
adminRouter.use((req, res, next) => {
  res.locals.activePath = req.baseUrl + (req.path === '/' ? '' : req.path); // e.g. /admin, /admin/users
  next();
});

function oid(id: string): ObjectId | null {
  try {
    return new ObjectId(id);
  } catch {
    return null;
  }
}
function actor(req: { user?: { _id?: unknown } | null }): string {
  return req.user?._id ? String(req.user._id) : 'unknown';
}

// Map a service error onto a UI response: a missing resource is the plain 404
// page; a validation/precondition ApiError flashes its (i18n) message back to
// `base`; anything else is an unexpected 500. This keeps the admin pages behaving
// exactly as before while the rules live in the shared services.
function fail(res: Response, base: string, err: unknown): void {
  if (err instanceof NotFoundError) {
    res.status(404).send('Not found');
    return;
  }
  if (err instanceof ApiError) {
    flash(res, base, err.i18nKey, err.vars, err.level);
    return;
  }
  console.error('admin handler error', err);
  res.status(500).send('Internal error');
}

// ---- LLM overlay helpers ----
type LlmByDay = Map<string, { spend: number; totalTokens: number }>;
type LlmScore = { spendRecent: number; tokensRecent: number; spendFull: number; tokensFull: number };

function llmByDay(rows: LlmDailyRow[] | null): LlmByDay | null {
  return rows ? new Map(rows.map((r) => [r.day, { spend: r.spend, totalTokens: r.totalTokens }])) : null;
}
function llmScore(rows: LlmDailyRow[] | null, recentSince: string, fullSince: string): LlmScore | null {
  if (!rows) return null;
  const recent = sumWindow(rows, recentSince);
  const full = sumWindow(rows, fullSince);
  return { spendRecent: recent.spend, tokensRecent: recent.tokens, spendFull: full.spend, tokensFull: full.tokens };
}
type LlmTotals = Map<string, { spend: number; tokens: number }>;
// Wrap a section's LLM totals as a ranking boost (peaks + weighting are applied by
// rankByActivity, over ranking candidates only). undefined when the section has no
// LLM data at all, so ranking collapses to activity-only. See design/llm-usage-plan.md.
function rankBoost(totals: LlmTotals): RankBoost | undefined {
  if (totals.size === 0) return undefined;
  return { totals, boostMax: config.llmBoostMax, costShare: config.llmBoostCostShare };
}

// Section peaks that anchor the shared bar ramp (spend in cents, tokens raw) —
// the LLM analogue of the green heatmap's per-section maxCount.
function llmPeaks(maps: (LlmByDay | null)[]): { spendCents: number; tokens: number } {
  let spendCents = 0;
  let tokens = 0;
  for (const m of maps) {
    if (!m) continue;
    for (const v of m.values()) {
      const c = Math.round(v.spend * 100);
      if (c > spendCents) spendCents = c;
      if (v.totalTokens > tokens) tokens = v.totalTokens;
    }
  }
  return { spendCents, tokens };
}

// ---- Lazy LLM loading ----
// The LiteLLM pull can be slow when cold, so no page blocks on it. Each page
// renders activity-only (withLlm=false: no proxy calls) and, when LLM is
// configured, marks the LLM-bearing block with `llmSrc`; the loader in
// partials/foot fetches that fragment route (withLlm=true) and swaps it in.
//
// Fragment routes render a bare partial. They answer with a status even on an
// unexpected error, so the loader shows its warning instead of spinning forever;
// a null model is a 404.
export async function sendLlmFragment(res: Response, view: string, build: () => Promise<object | null>): Promise<void> {
  let closed = res.destroyed || res.writableEnded;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let close!: () => void;
  const stop = new Promise<null>((resolve) => {
    close = () => { closed = true; resolve(null); };
    res.once('close', close);
    timer = setTimeout(() => { expired = true; resolve(null); }, config.llmTimeoutMs);
  });
  const live = () => !closed && !expired && !res.destroyed && !res.writableEnded;
  // Closing a viewer only releases its response; shared proxy pulls keep their
  // own deadline/lease and populate the cache for other viewers when they finish.
  const work = (async () => {
    if (!live()) return null;
    const model = await build();
    if (!live()) return null;
    if (!model) return { status: 404, html: 'Not found' };
    const html = await new Promise<string>((resolve, reject) => {
      res.render(view, model, (err: Error | null, html: string) => err ? reject(err) : resolve(html));
    });
    return { status: 200, html };
  })();
  try {
    const result = await Promise.race([work, stop]);
    if (closed || res.destroyed || res.writableEnded) return;
    if (expired) res.status(504).send('LLM fragment deadline exceeded');
    else if (result) res.status(result.status).send(result.html);
  } catch (err) {
    if (live()) {
      console.error('LLM fragment error', err);
      res.status(500).send('Internal error');
    }
  } finally {
    clearTimeout(timer);
    res.removeListener('close', close);
  }
}

// What a detail page's activity block (partials/activity) is built from.
interface ActivitySubject {
  dailyCounts: (sinceDay: string) => Promise<Map<string, number>>;
  llmOn: () => boolean;
  llmDaily: (sinceDay: string) => Promise<LlmDailyRow[] | null>;
  llmSrc: string; // this block's fragment route
}
function appActivity(appKey: string): ActivitySubject {
  return {
    dailyCounts: (since) => dailyCountsForApp(appKey, since),
    llmOn: llmConfigured,
    llmDaily: (since) => fetchAppLlmDaily(appKey, since),
    llmSrc: `/admin/apps/${encodeURIComponent(appKey)}/llm`,
  };
}
function userActivity(id: ObjectId, email: string): ActivitySubject {
  return {
    dailyCounts: (since) => dailyCountsForUser(id, since),
    llmOn: llmUserConfigured, // per-user is gated on LLM_PROXY_USER_KEY
    llmDaily: (since) => fetchUserLlmDaily(email, since),
    llmSrc: `/admin/users/${String(id)}/llm`,
  };
}

// Activity heatmap + optional LLM overlay and score rows for one app or user.
// A proxy failure degrades to activity-only with an inline warning.
async function buildActivity(s: ActivitySubject, withLlm: boolean) {
  const now = Date.now();
  const heatSince = heatmapSinceDay(now, config.usageHeatmapDays);
  const rankSince = heatmapSinceDay(now, DASHBOARD_RANK_DAYS);
  const dayCounts = await s.dailyCounts(heatSince);
  let llmWarning = false;
  let rows: LlmDailyRow[] | null = null;
  if (withLlm && s.llmOn()) {
    try {
      rows = await s.llmDaily(heatSince);
    } catch {
      llmWarning = true;
    }
  }
  const byDay = llmByDay(rows);
  const peak = llmPeaks([byDay]);
  const heatmap = buildHeatmap(dayCounts, now, config.usageHeatmapDays, {
    llmByDay: byDay ?? undefined,
    llmSpendScaleCents: peak.spendCents,
    llmTokenScale: peak.tokens,
  });
  return {
    heatmap, heatmapDays: config.usageHeatmapDays, rankDays: DASHBOARD_RANK_DAYS,
    llm: llmScore(rows, rankSince, heatSince), llmOn: !!byDay, llmWarning,
    llmSrc: !withLlm && s.llmOn() ? s.llmSrc : null,
  };
}

// Admin landing → the dashboard (first sidebar item, the panel's overview).
adminRouter.get('/', (_req, res) => res.redirect('/admin/dashboard'));

// ---- Dashboard ----
// Overview of recent activity: Top apps and Top users, each ranked by activity
// over a short trailing window (DASHBOARD_RANK_DAYS) so the lists track what's
// busy now. Every card carries the same full-window heatmap shown on that
// entity's own page, and links through to it. LLM data (ranking boost + overlay)
// loads lazily: /dashboard/llm serves the re-ranked body fragment.
adminRouter.get('/dashboard', async (req, res) => {
  const model = await buildDashboard(Date.now(), false);
  res.render('admin/dashboard', { user: req.user, isAdmin: true, ...model });
});

adminRouter.get('/dashboard/llm', (_req, res) =>
  sendLlmFragment(res, 'admin/_dashboard-body', () => buildDashboard(Date.now(), true)));

async function buildDashboard(now: number, withLlm: boolean) {
  const rankSince = heatmapSinceDay(now, DASHBOARD_RANK_DAYS);
  const heatSince = heatmapSinceDay(now, config.usageHeatmapDays);
  // Rows are pulled/cached from the wider of the two windows so the composite
  // ranking (rank window) and the winner heatmaps (heatmap window) share one pull.
  const loadSince = heatSince < rankSince ? heatSince : rankSince;
  const limit = config.dashboardTopLimit;
  const activity = await dashboardActivitySnapshot(loadSince);

  // Composite ranking: activity + a bounded LLM boost, scored across ALL entities
  // before cutting to the top N. LLM totals reuse the cached row pull (no extra
  // proxy traffic); a proxy failure degrades to activity-only ranking + a warning.
  let llmWarning = false;
  // A failed proxy pull evicts its cached (rejected) promise, so re-fetching it for
  // the overlay below would incur a *second* timeout in the same request. Track
  // the failure per section and skip that section's overlay fetch when it's down.
  let appLlmDown = false;
  let userLlmDown = false;
  const safeTotals = async (p: Promise<LlmTotals>, markDown: () => void): Promise<LlmTotals> => {
    try {
      return await p;
    } catch {
      llmWarning = true;
      markDown();
      return new Map();
    }
  };
  const [appTotals, userTotals] = await Promise.all([
    withLlm ? safeTotals(fetchAllAppLlmTotals(loadSince, rankSince), () => { appLlmDown = true; }) : new Map() as LlmTotals,
    withLlm ? safeTotals(fetchAllUserLlmTotals(loadSince, rankSince), () => { userLlmDown = true; }) : new Map() as LlmTotals,
  ]);
  const [topApps, topUsers] = await Promise.all([
    topAppsByActivity(rankSince, limit, rankBoost(appTotals), activity),
    topUsersByActivity(rankSince, limit, rankBoost(userTotals), activity),
  ]);
  // The intro copy reflects whether the RANKING used LLM data (rank window), which
  // is not the same as the per-card overlay having data (heatmap window): when
  // USAGE_HEATMAP_DAYS is narrower than the rank window, LLM usage can shape the
  // order while the overlay shows none. True iff a displayed entity carries LLM
  // totals, so the boost actually bore on what's on screen.
  const compositeRanking =
    topApps.some((a) => appTotals.has(a.app_key)) || topUsers.some((u) => userTotals.has(u.email));
  // Each card carries the full-window heatmap and an activity score over both
  // windows: `active` is Σ DAU over the short rank window; `scoreFull` is Σ DAU
  // over the heatmap window (the same days the heatmap draws). sumCounts folds
  // the per-day counts we already fetched for the heatmap.
  const sumCounts = (m: Map<string, number>): number => {
    let n = 0;
    m.forEach((v) => { n += v; });
    return n;
  };
  const maxCount = (ms: Map<string, number>[]): number => {
    let n = 0;
    ms.forEach((m) => m.forEach((v) => { if (v > n) n = v; }));
    return n;
  };
  const trimCounts = (counts: Map<string, number> | undefined) =>
    new Map([...(counts ?? [])].filter(([day]) => day >= heatSince));
  const appCounts = topApps.map((a) => trimCounts(activity.appCounts.get(a.app_key)));
  const userCounts = topUsers.map((u) => trimCounts(activity.userCounts.get(u.user_id)));
  // Shading anchors to the busiest day in the section, so cards stay comparable
  // against each other rather than each maxing out its own scale. The two
  // sections anchor separately: app cards count distinct users per day, user
  // cards count distinct apps per day — different units, usually very different
  // ranges, and one shared scale would wash out whichever section runs smaller.
  const appScale = maxCount(appCounts);
  const userScale = maxCount(userCounts);

  // LLM overlay (optional). One shared proxy fetch serves the whole section (the
  // module caches by window); per-card failures are isolated via allSettled and
  // set an inline warning while other cards still show their data. No redirect.
  // Bucket over heatSince but load from loadSince, so this reuses the ranking's
  // cached pull even when USAGE_HEATMAP_DAYS is narrower than the rank window.
  const fetchSection = async (
    keys: string[],
    fn: (k: string, since: string, loadSince: string) => Promise<LlmDailyRow[] | null>,
  ): Promise<(LlmDailyRow[] | null)[]> => {
    const settled = await Promise.allSettled(keys.map((k) => fn(k, heatSince, loadSince)));
    return settled.map((s) => {
      if (s.status === 'fulfilled') return s.value;
      llmWarning = true;
      return null;
    });
  };
  const [appLlm, userLlm] = await Promise.all([
    withLlm && llmConfigured() && !appLlmDown ? fetchSection(topApps.map((a) => a.app_key), fetchAppLlmDaily) : Promise.resolve(topApps.map(() => null)),
    withLlm && llmUserConfigured() && !userLlmDown ? fetchSection(topUsers.map((u) => u.email), fetchUserLlmDaily) : Promise.resolve(topUsers.map(() => null)),
  ]);
  const appByDay = appLlm.map(llmByDay);
  const userByDay = userLlm.map(llmByDay);
  const appPeak = llmPeaks(appByDay);
  const userPeak = llmPeaks(userByDay);
  const appLlmOn = appByDay.some((m) => m);
  const userLlmOn = userByDay.some((m) => m);

  const appCards = topApps.map((a, i) => ({
    ...a,
    scoreFull: sumCounts(appCounts[i]),
    heatmap: buildHeatmap(appCounts[i], now, config.usageHeatmapDays, {
      scaleMax: appScale,
      llmByDay: appByDay[i] ?? undefined,
      llmSpendScaleCents: appPeak.spendCents,
      llmTokenScale: appPeak.tokens,
    }),
    llm: llmScore(appLlm[i], rankSince, heatSince),
  }));
  const userCards = topUsers.map((u, i) => ({
    ...u,
    scoreFull: sumCounts(userCounts[i]),
    heatmap: buildHeatmap(userCounts[i], now, config.usageHeatmapDays, {
      scaleMax: userScale,
      llmByDay: userByDay[i] ?? undefined,
      llmSpendScaleCents: userPeak.spendCents,
      llmTokenScale: userPeak.tokens,
    }),
    llm: llmScore(userLlm[i], rankSince, heatSince),
  }));
  // Exact width one full-window heatmap card needs, from its real column count:
  // cols × colW + (cols-1) gaps, + card padding (32) + border (2). A tri-metric
  // LLM cell is 14px (vs 11px) wide, so a column is 17px (14+3 gap) not 14px.
  const weeks = (appCards[0] ?? userCards[0])?.heatmap.weeks.length ?? 0;
  const cardW = weeks ? weeks * (appLlmOn || userLlmOn ? 17 : 14) - 3 + 34 : 760;
  return {
    appCards, userCards, appLlmOn, userLlmOn, compositeRanking, llmWarning, cardW,
    llmSrc: !withLlm && llmConfigured() ? '/admin/dashboard/llm' : null,
    heatmapDays: config.usageHeatmapDays, rankDays: DASHBOARD_RANK_DAYS, topN: limit,
  };
}

// ---- Users ----
adminRouter.get('/users', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const users = await usersSvc.listUsers(q || undefined);
  res.render('admin/users', { user: req.user, isAdmin: true, users, q, managementConfigured: managementConfigured(), msg: req.query.msg || null });
});

adminRouter.get('/users/new', async (req, res) => {
  const roles = await col.roles.find().sort({ key: 1 }).toArray();
  res.render('admin/user-new', { user: req.user, isAdmin: true, roles, managementConfigured: managementConfigured() });
});

adminRouter.post('/users', async (req, res) => {
  try {
    const { id } = await usersSvc.createUser(
      { email: req.body.email, name: req.body.name, department: req.body.department, roles: req.body.roles },
      actor(req),
    );
    flash(res, `/admin/users/${id}`, 'flash.userCreated');
  } catch (err) {
    fail(res, '/admin/users/new', err);
  }
});

// --- Batch user import (CSV). Defined BEFORE /users/:id so the :id route
// doesn't capture the literal "import" segment. ---
adminRouter.get('/users/import', async (req, res) => {
  // Only EXTERNAL roles (key starts with ext_) are assignable in bulk — a guard so
  // a batch import can never accidentally grant a privileged role.
  const roles = (await col.roles.find().sort({ key: 1 }).toArray()).filter((r) => r.key.startsWith('ext_'));
  res.render('admin/users-import', { user: req.user, isAdmin: true, roles, managementConfigured: managementConfigured() });
});

adminRouter.post('/users/import', importUpload.single('file'), validateAdminCsrf, async (req, res) => {
  if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
    return flash(res, '/admin/users/import', 'flash.importNoFile');
  }
  const autoRule = req.body.auto_rule === 'on';
  const role = String(req.body.role || '').trim();

  // CSV → 2-D cell array → { email, name } roster. (File parsing stays
  // in the UI; the API import endpoint accepts the roster as JSON directly.)
  let roster: { email: string; name: string }[];
  try {
    roster = parseRoster(parseCsvRows(decodeCsvBuffer(req.file.buffer)));
  } catch (err) {
    console.error('roster parse failed', err);
    return flash(res, '/admin/users/import', 'flash.importParseFailed');
  }
  if (roster.length === 0) return flash(res, '/admin/users/import', 'flash.importEmpty');
  if (roster.length > IMPORT_MAX_ROWS) {
    return flash(res, '/admin/users/import', 'flash.importTooManyRows', { max: IMPORT_MAX_ROWS });
  }

  try {
    if (req.get('X-Menagerai-Enhance') === '1') {
      const job = await createImportJob(roster,
        { role, autoRule, source: String(req.file.originalname || '').trim() },
        actor(req), req.get('Idempotency-Key'));
      res.status(202).json(job);
      return;
    }
    const { counts, problems, role: appliedRole } = await usersSvc.importRoster(
      roster,
      { role, autoRule, source: String(req.file.originalname || '').trim() },
      actor(req),
    );
    res.render('admin/users-import-result', { user: req.user, isAdmin: true, counts, problems, role: appliedRole });
  } catch (err) {
    fail(res, '/admin/users/import', err);
  }
});

// Progress reads/resumes never redirect: the enhanced form polls this exact ID.
function failImportJob(res: Response, err: unknown): void {
  if (err instanceof ApiError) { res.status(err.status).json({ error: err.i18nKey }); return; }
  console.error('Import job handler failed');
  res.status(500).json({ error: 'error.internal' });
}
adminRouter.get('/import-jobs/:id', async (req, res) => {
  try { res.json(await getImportJob(req.params.id)); }
  catch (err) { failImportJob(res, err); }
});
adminRouter.post('/import-jobs/:id/resume', async (req, res) => {
  try { res.status(202).json(await resumeImportJob(req.params.id, actor(req))); }
  catch (err) { failImportJob(res, err); }
});

adminRouter.get('/users/:id/llm', (req, res) =>
  sendLlmFragment(res, 'partials/activity', async () => {
    const id = oid(req.params.id);
    const target = id && (await col.users.findOne({ _id: id }));
    return id && target ? buildActivity(userActivity(id, target.email), true) : null;
  }));

async function userAccessPreview(idString: string) {
  const id = oid(idString);
  if (!id) return null;
  const target = await col.users.findOne({ _id: id });
  if (!target) return null;
  const [roles, apps] = await Promise.all([
    col.roles.find().sort({ key: 1 }).toArray(),
    col.apps.find({ status: 'active' }).sort({ name: 1 }).toArray(),
  ]);
  const targetRoles = roles.filter((r) => (target.roles || []).includes(r.key));
  const access = apps.map((a) => ({ app: a.key, allowed: decideFrom(target, a, targetRoles).allowed }));
  return { id, target, roles, apps, access };
}
adminRouter.get('/users/:id/access-preview', async (req, res) => {
  const preview = await userAccessPreview(req.params.id);
  if (!preview) return res.status(404).send('Not found');
  res.set({ 'Cache-Control': 'no-store', 'X-Menagerai-Fragment': 'access-preview' });
  res.render('partials/user-access-preview', preview);
});
adminRouter.get('/users/:id', async (req, res) => {
  const preview = await userAccessPreview(req.params.id);
  if (!preview) return res.status(404).send('Not found');
  const { id, target, roles, apps, access } = preview;
  // Usage: most-used apps + an activity heatmap (apps active per day).
  const [topApps, activity] = await Promise.all([
    topAppsForUser(target._id as ObjectId, config.usageTopLimit),
    buildActivity(userActivity(id, target.email), false),
  ]);
  res.render('admin/user', {
    user: req.user, isAdmin: true, target, roles, apps, access, topApps, ...activity,
    isSuperadmin: isSuperadmin(target.email), msg: req.query.msg || null,
  });
});

// Edit profile (name, department). Email is immutable by design — a wrong email
// means delete + recreate the user (it is the identity key Logto asserts).
adminRouter.post('/users/:id/profile', async (req, res) => {
  const base = `/admin/users/${req.params.id}`;
  try {
    const { syncWarning } = await usersSvc.updateProfile(req.params.id, { name: req.body.name, department: req.body.department }, actor(req));
    if (syncWarning) flash(res, base, 'flash.profileSyncFailed', undefined, 'warning');
    else flash(res, base, 'flash.profileUpdated');
  } catch (err) {
    fail(res, base, err);
  }
});

adminRouter.post('/users/:id/roles', async (req, res) => {
  const base = `/admin/users/${req.params.id}`;
  try {
    await usersSvc.setRoles(req.params.id, req.body.roles, actor(req));
    flash(res, base, 'flash.rolesUpdated', undefined, undefined, { url: base + '/access-preview', target: 'userAccessPreview' });
  } catch (err) {
    fail(res, base, err);
  }
});

adminRouter.post('/users/:id/overrides', async (req, res) => {
  const base = `/admin/users/${req.params.id}`;
  try {
    await usersSvc.setOverride(req.params.id, { app: req.body.app, effect: req.body.effect, reason: req.body.reason }, actor(req));
    flash(res, base, 'flash.overrideSet');
  } catch (err) {
    fail(res, base, err);
  }
});

adminRouter.post('/users/:id/overrides/delete', async (req, res) => {
  const base = `/admin/users/${req.params.id}`;
  try {
    await usersSvc.deleteOverride(req.params.id, String(req.body.app || ''), actor(req));
    flash(res, base, 'flash.overrideRemoved');
  } catch (err) {
    fail(res, base, err);
  }
});

adminRouter.post('/users/:id/disable', async (req, res) => {
  const base = `/admin/users/${req.params.id}`;
  try {
    await usersSvc.disableUser(req.params.id, actor(req));
    flash(res, base, 'flash.userDisabled');
  } catch (err) {
    fail(res, base, err);
  }
});

adminRouter.post('/users/:id/enable', async (req, res) => {
  const base = `/admin/users/${req.params.id}`;
  try {
    await usersSvc.enableUser(req.params.id, actor(req));
    flash(res, base, 'flash.userEnabled');
  } catch (err) {
    fail(res, base, err);
  }
});

adminRouter.post('/users/:id/delete', async (req, res) => {
  const base = `/admin/users/${req.params.id}`;
  try {
    await usersSvc.deleteUser(req.params.id, actor(req));
    flash(res, '/admin/users', 'flash.userDeleted');
  } catch (err) {
    fail(res, base, err);
  }
});

// ---- Roles ----
adminRouter.get('/roles', async (req, res) => {
  const roles = await col.roles.find().sort({ key: 1 }).toArray();
  res.render('admin/roles', { user: req.user, isAdmin: true, roles, msg: req.query.msg || null });
});

adminRouter.post('/roles', async (req, res) => {
  try {
    const { key } = await rolesSvc.createRole({ key: req.body.key, name: req.body.name, description: req.body.description }, actor(req));
    flash(res, `/admin/roles/${key}`, 'flash.roleCreated');
  } catch (err) {
    fail(res, '/admin/roles', err);
  }
});

adminRouter.get('/roles/:key', async (req, res) => {
  const role = await col.roles.findOne({ key: req.params.key });
  if (!role) return res.status(404).send('Not found');
  const apps = await col.apps.find({ status: 'active' }).sort({ name: 1 }).toArray();
  // Only offer apps this role doesn't already grant, so the "add grant" picker
  // can't re-add a duplicate; when none are left the picker is disabled.
  const granted = new Set((role.grants || []).map((g) => g.app));
  const availableApps = apps.filter((a) => !granted.has(a.key));
  res.render('admin/role', { user: req.user, isAdmin: true, role, availableApps, protectedRole: PROTECTED_ROLE, msg: req.query.msg || null });
});

// Edit a role's display fields (name, description). The key is edited separately.
adminRouter.post('/roles/:key/edit', async (req, res) => {
  const base = `/admin/roles/${req.params.key}`;
  try {
    await rolesSvc.editRole(req.params.key, { name: req.body.name, description: req.body.description }, actor(req));
    flash(res, base, 'flash.roleUpdated');
  } catch (err) {
    fail(res, base, err);
  }
});

// Rename a role's key. The key is a stable identifier referenced from
// users.roles, so the rename cascades to every holder.
adminRouter.post('/roles/:key/rename', async (req, res) => {
  const base = `/admin/roles/${req.params.key}`;
  try {
    const { key, usersUpdated } = await rolesSvc.renameRole(req.params.key, String(req.body.new_key || ''), actor(req));
    flash(res, `/admin/roles/${key}`, 'flash.roleKeyRenamed', { count: usersUpdated });
  } catch (err) {
    fail(res, base, err);
  }
});

adminRouter.post('/roles/:key/grants', async (req, res) => {
  const base = `/admin/roles/${req.params.key}`;
  try {
    await rolesSvc.addGrant(req.params.key, String(req.body.app || ''), actor(req));
    flash(res, base, 'flash.grantSet');
  } catch (err) {
    fail(res, base, err);
  }
});

adminRouter.post('/roles/:key/grants/delete', async (req, res) => {
  const base = `/admin/roles/${req.params.key}`;
  try {
    await rolesSvc.deleteGrant(req.params.key, String(req.body.app || ''), actor(req));
    flash(res, base, 'flash.grantRemoved');
  } catch (err) {
    fail(res, base, err);
  }
});

adminRouter.post('/roles/:key/delete', async (req, res) => {
  const base = `/admin/roles/${req.params.key}`;
  try {
    const { usersUnassigned } = await rolesSvc.deleteRole(req.params.key, actor(req));
    flash(res, '/admin/roles', 'flash.roleDeleted', { count: usersUnassigned });
  } catch (err) {
    fail(res, base, err);
  }
});

// ---- Apps ----
adminRouter.get('/apps', async (req, res) => {
  const [apps, groups] = await Promise.all([col.apps.find().sort({ name: 1 }).toArray(), groupsSvc.listGroups()]);
  const groupNames = Object.fromEntries(groups.map((g) => [g.key, g.name]));
  res.render('admin/apps', { user: req.user, isAdmin: true, apps, groupNames, msg: req.query.msg || null });
});

adminRouter.post('/apps', async (req, res) => {
  try {
    const { key } = await appsSvc.createApp({ key: req.body.key, name: req.body.name, description: req.body.description }, actor(req));
    flash(res, `/admin/apps/${key}`, 'flash.appRegistered');
  } catch (err) {
    fail(res, '/admin/apps', err);
  }
});

adminRouter.get('/app-groups/order', async (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ keys: (await groupsSvc.listGroups()).map((group) => group.key) });
});

adminRouter.get('/apps/:key/llm', (req, res) =>
  sendLlmFragment(res, 'partials/activity', async () => {
    const app = await col.apps.findOne({ key: req.params.key });
    return app ? buildActivity(appActivity(app.key), true) : null;
  }));

async function appAccessPreview(key: string) {
  const app = await col.apps.findOne({ key });
  if (!app) return null;
  const [users, roles] = await Promise.all([
    col.users.find({ status: 'active' }).toArray(),
    col.roles.find().toArray(),
  ]);
  const byRole = new Map(roles.map((r) => [r.key, r]));
  const access = users.filter((u) => decideFrom(u, app,
    (u.roles || []).flatMap((key) => { const r = byRole.get(key); return r ? [r] : []; }),
  ).allowed).map((u) => ({ email: u.email }));
  return { app, access };
}
adminRouter.get('/apps/:key/access-preview', async (req, res) => {
  const preview = await appAccessPreview(req.params.key);
  if (!preview) return res.status(404).send('Not found');
  res.set({ 'Cache-Control': 'no-store', 'X-Menagerai-Fragment': 'access-preview' });
  res.render('partials/app-access-preview', preview);
});
adminRouter.get('/apps/:key', async (req, res) => {
  const preview = await appAccessPreview(req.params.key);
  if (!preview) return res.status(404).send('Not found');
  const { app, access } = preview;
  // Usage: power users + an activity heatmap (users active per day).
  const [topUsers, activity, groups] = await Promise.all([
    topUsersForApp(app.key, config.usageTopLimit),
    buildActivity(appActivity(app.key), false),
    groupsSvc.listGroups(),
  ]);
  res.render('admin/app', {
    user: req.user, isAdmin: true, app, access, topUsers, ...activity,
    defaultBaseUrls: config.defaultBaseUrls,
    groups,
    msg: req.query.msg || null,
  });
});

adminRouter.post('/apps/:key', async (req, res) => {
  const base = `/admin/apps/${req.params.key}`;
  try {
    await appsSvc.updateApp(
      req.params.key,
      { name: req.body.name, description: req.body.description, status: req.body.status, public_paths: req.body.public_paths, default_base_url: req.body.default_base_url, group: req.body.group },
      actor(req),
    );
    flash(res, base, 'flash.appUpdated', undefined, undefined, { url: base + '/access-preview', target: 'appAccessPreview' });
  } catch (err) {
    fail(res, base, err);
  }
});

// Rename an app's key. The key is also the /apps/<key> URL path segment and is
// referenced from role grants, user overrides and usage rows — so the rename
// cascades to all of them. NOTE: the deployment (Coolify FQDN path +
// APP_BASE_PATH + the gateway route) must be updated to match, or the app
// becomes unreachable; the UI warns about this.
adminRouter.post('/apps/:key/rename', async (req, res) => {
  const base = `/admin/apps/${req.params.key}`;
  try {
    const { key } = await appsSvc.renameApp(req.params.key, String(req.body.new_key || ''), actor(req));
    flash(res, `/admin/apps/${key}`, 'flash.appKeyRenamed', { key });
  } catch (err) {
    fail(res, base, err);
  }
});

adminRouter.post('/apps/:key/delete', async (req, res) => {
  const base = `/admin/apps/${req.params.key}`;
  try {
    await appsSvc.deleteApp(req.params.key, actor(req));
    flash(res, '/admin/apps', 'flash.appDeleted');
  } catch (err) {
    fail(res, base, err);
  }
});

adminRouter.post('/apps/:key/regenerate-secret', async (req, res) => {
  const base = `/admin/apps/${req.params.key}`;
  try {
    await appsSvc.regenerateSecret(req.params.key, actor(req));
    flash(res, base, 'flash.secretRegenerated');
  } catch (err) {
    fail(res, base, err);
  }
});

// ---- App groups (display-only launcher folders) ----
adminRouter.get('/app-groups', async (req, res) => {
  const [groups, apps] = await Promise.all([groupsSvc.listGroups(), col.apps.find().toArray()]);
  const counts = new Map<string, number>();
  for (const a of apps) if (a.group) counts.set(a.group, (counts.get(a.group) || 0) + 1);
  res.render('admin/app-groups', {
    user: req.user, isAdmin: true,
    groups: groups.map((g) => ({ ...g, appCount: counts.get(g.key) || 0 })),
    msg: req.query.msg || null,
  });
});

// SortableJS (drag-to-reorder on the page above), served from node_modules so
// the admin UI doesn't depend on a public CDN.
const sortableJs = require.resolve('sortablejs/Sortable.min.js');
adminRouter.get('/vendor/sortable.min.js', (_req, res) => {
  res.type('application/javascript').sendFile(sortableJs, { maxAge: '1d' });
});

adminRouter.post('/app-groups', async (req, res) => {
  try {
    await groupsSvc.createGroup({ key: req.body.key, name: req.body.name }, actor(req));
    flash(res, '/admin/app-groups', 'flash.appGroupCreated');
  } catch (err) {
    fail(res, '/admin/app-groups', err);
  }
});

// Registered before '/app-groups/:key' ('reorder' is a reserved group key).
// keys arrives as a repeated form field; a single group posts a scalar.
adminRouter.post('/app-groups/reorder', async (req, res) => {
  try {
    const raw = req.body.keys;
    const keys = Array.isArray(raw) ? raw.map(String) : raw === undefined ? [] : [String(raw)];
    await groupsSvc.reorderGroups(keys, actor(req));
    flash(res, '/admin/app-groups', 'flash.appGroupsReordered');
  } catch (err) {
    fail(res, '/admin/app-groups', err);
  }
});

adminRouter.post('/app-groups/:key', async (req, res) => {
  try {
    await groupsSvc.editGroup(req.params.key, { name: req.body.name }, actor(req));
    flash(res, '/admin/app-groups', 'flash.appGroupUpdated');
  } catch (err) {
    fail(res, '/admin/app-groups', err);
  }
});

adminRouter.post('/app-groups/:key/move', async (req, res) => {
  try {
    await groupsSvc.moveGroup(req.params.key, req.body.dir, actor(req));
    flash(res, '/admin/app-groups', 'flash.appGroupsReordered');
  } catch (err) {
    fail(res, '/admin/app-groups', err);
  }
});

adminRouter.post('/app-groups/:key/delete', async (req, res) => {
  try {
    await groupsSvc.deleteGroup(req.params.key, actor(req));
    flash(res, '/admin/app-groups', 'flash.appGroupDeleted');
  } catch (err) {
    fail(res, '/admin/app-groups', err);
  }
});

// ---- Email allow rules ----
adminRouter.get('/email-rules', async (req, res) => {
  const rules = await col.emailRules.find().sort({ created_at: -1 }).toArray();
  res.render('admin/email-rules', { user: req.user, isAdmin: true, rules, msg: req.query.msg || null });
});

adminRouter.post('/email-rules', async (req, res) => {
  try {
    await rulesSvc.createRule({ type: req.body.type, pattern: req.body.pattern, description: req.body.description }, actor(req));
    flash(res, '/admin/email-rules', 'flash.ruleAdded');
  } catch (err) {
    fail(res, '/admin/email-rules', err);
  }
});

// Edit just the description (type and pattern are the rule's identity and stay
// immutable, like a user's email — to change those, delete and re-add).
adminRouter.post('/email-rules/:id/description', async (req, res) => {
  try {
    await rulesSvc.updateDescription(req.params.id, String(req.body.description || ''), actor(req));
    flash(res, '/admin/email-rules', 'flash.ruleUpdated');
  } catch (err) {
    fail(res, '/admin/email-rules', err);
  }
});

adminRouter.post('/email-rules/:id/toggle', async (req, res) => {
  try {
    await rulesSvc.toggleRule(req.params.id, actor(req));
    flash(res, '/admin/email-rules', 'flash.ruleUpdated');
  } catch (err) {
    fail(res, '/admin/email-rules', err);
  }
});

adminRouter.post('/email-rules/:id/delete', async (req, res) => {
  try {
    await rulesSvc.deleteRule(req.params.id, actor(req));
    flash(res, '/admin/email-rules', 'flash.ruleDeleted');
  } catch (err) {
    fail(res, '/admin/email-rules', err);
  }
});

// ---- API access (self-service, per-admin API keys) ----
// Keys are owner-scoped: an admin only ever sees and revokes their own. The full
// secret is shown exactly once, on creation; thereafter only the masked form.
adminRouter.get('/api-keys', async (req, res) => {
  const keys = await listApiKeys(req.user!._id as ObjectId);
  res.render('admin/api-keys', { user: req.user, isAdmin: true, keys, mask: maskedDisplay, newKey: null, msg: req.query.msg || null });
});

adminRouter.post('/api-keys', async (req, res) => {
  try {
    const { key, secret } = await createApiKey(req.user!._id as ObjectId, String(req.body.name || ''));
    const keys = await listApiKeys(req.user!._id as ObjectId);
    // Render directly (not PRG) so the one-time secret can be shown — it is never
    // persisted in plaintext and cannot be recovered later.
    res.render('admin/api-keys', { user: req.user, isAdmin: true, keys, mask: maskedDisplay, newKey: { name: key.name, secret }, msg: null });
  } catch (err) {
    fail(res, '/admin/api-keys', err);
  }
});

adminRouter.post('/api-keys/:id/revoke', async (req, res) => {
  try {
    await revokeApiKey(req.user!._id as ObjectId, req.params.id);
    flash(res, '/admin/api-keys', 'flash.apiKeyRevoked');
  } catch (err) {
    fail(res, '/admin/api-keys', err);
  }
});

// ---- API documentation (Swagger UI) ----
// Auto-generated from the route registry; served only to logged-in admins (this
// whole router is behind requireAdmin). Assets are served same-origin from the
// swagger-ui-dist package — gated pages must not depend on a public CDN.
adminRouter.get('/openapi.json', (_req, res) => res.json(buildOpenApiDocument()));
adminRouter.use('/docs-assets', express.static(swaggerAssetsPath(), { maxAge: '1d' }));
adminRouter.get('/docs', (_req, res) => res.type('html').send(swaggerHtml('/admin/docs-assets', '/admin/openapi.json')));

// ---- Audit log ----
adminRouter.get('/audit', async (req, res) => {
  const logs = await rulesSvc.listAudit();
  res.render('admin/audit', { user: req.user, isAdmin: true, logs });
});
