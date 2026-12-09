import { ObjectId } from 'mongodb';
import { col } from './db';
import { config } from './config';
import { ttlCache } from './ttl-cache';

// ---- Day bucketing (pure) ----

// The business day ('YYYY-MM-DD') for an instant, in the given IANA timezone.
// en-CA formats as YYYY-MM-DD; the timeZone option applies the zone offset (any
// IANA zone, DST included). Pure and deterministic — unit-testable.
const dayFormatters = new Map<string, Intl.DateTimeFormat>();
export function usageDay(ms: number, timeZone: string = config.timezone): string {
  let formatter = dayFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    if (dayFormatters.size >= 16) dayFormatters.delete(dayFormatters.keys().next().value!);
    dayFormatters.set(timeZone, formatter);
  }
  return formatter.format(new Date(ms));
}

function toOid(id: ObjectId | string): ObjectId {
  return typeof id === 'string' ? new ObjectId(id) : id;
}

// ---- Write path ----

// In-process write-suppression: once we've recorded (user, app) for the current
// day in this process, skip the DB entirely (the asset/XHR-storm common case).
// Correctness does NOT depend on this — the unique (user_id, app_key, day) index
// makes the upsert idempotent across restarts and replicas. The set is bounded
// by today's active pairs and cleared on day rollover.
const seen = new Set<string>();
let seenDay = '';

// Drop the in-process write-suppression set. Used by the demo-mode reset, which
// wipes usage_daily: without this, `seen` would keep suppressing the DB write for
// any (user, app) already recorded today, so post-reset activity would silently
// not re-appear until the day rolls over. A no-op for normal operation.
export function clearUsageDedup(): void {
  seen.clear();
  seenDay = '';
}

// Record one successful access. Best-effort, like audit(): never throws, so the
// gateway can fire-and-forget it without awaiting and without risking the request.
export async function recordUsage(
  userId: ObjectId | string,
  appKey: string,
): Promise<void> {
  const day = usageDay(Date.now());
  if (day !== seenDay) {
    seen.clear();
    seenDay = day;
  }
  const key = `${String(userId)}:${appKey}:${day}`;
  if (seen.has(key)) return;
  seen.add(key);

  try {
    const now = new Date();
    const oid = toOid(userId);
    await col.usageDaily.updateOne(
      { user_id: oid, app_key: appKey, day },
      { $setOnInsert: { user_id: oid, app_key: appKey, day, first_at: now }, $set: { last_at: now } },
      { upsert: true },
    );
  } catch (err) {
    // Don't poison the dedup entry: drop it so a later request retries the write.
    seen.delete(key);
    console.error('usage write failed', err);
  }
}

// ---- Read path: totals ----

export interface AppUsageRow {
  app_key: string;
  days: number;
  last: Date | null;
}
export interface UserUsageRow {
  user_id: string;
  email: string;
  days: number;
  last: Date | null;
}

// Apps this user has used most (by active-day count).
export async function topAppsForUser(userId: ObjectId | string, limit: number): Promise<AppUsageRow[]> {
  const rows = await col.usageDaily
    .aggregate<{ _id: string; days: number; last: Date }>([
      { $match: { user_id: toOid(userId) } },
      { $group: { _id: '$app_key', days: { $sum: 1 }, last: { $max: '$last_at' } } },
      { $sort: { days: -1, last: -1 } },
      { $limit: limit },
    ])
    .toArray();
  return rows.map((r) => ({ app_key: r._id, days: r.days, last: r.last ?? null }));
}

// Power users of this app (by active-day count), with emails resolved by join.
export async function topUsersForApp(appKey: string, limit: number): Promise<UserUsageRow[]> {
  const rows = await col.usageDaily
    .aggregate<{ _id: ObjectId; days: number; last: Date }>([
      { $match: { app_key: appKey } },
      { $group: { _id: '$user_id', days: { $sum: 1 }, last: { $max: '$last_at' } } },
      { $sort: { days: -1, last: -1 } },
      { $limit: limit },
    ])
    .toArray();
  const ids = rows.map((r) => r._id);
  const users = await col.users.find({ _id: { $in: ids } }).project({ email: 1 }).toArray();
  const emailById = new Map(users.map((u) => [String(u._id), (u as { email: string }).email]));
  return rows
    .filter((r) => emailById.has(String(r._id))) // drop deleted users
    .map((r) => ({ user_id: String(r._id), email: emailById.get(String(r._id)) as string, days: r.days, last: r.last ?? null }));
}

// ---- Read path: global activity rankings (dashboard) ----

// The dashboard ranks by RECENT activity, not all-time totals — a shorter window
// so the lists track what's busy now. The per-card heatmaps still cover the full
// USAGE_HEATMAP_DAYS window (the same view as each entity's own page).
export const DASHBOARD_RANK_DAYS = 30;

export interface AppActivity {
  app_key: string;
  name: string;
  active: number; // active user-days in the window (Σ DAU)
}
export interface UserActivity {
  user_id: string;
  email: string;
  name?: string; // optional — users may have no name set
  active: number; // active app-days in the window
}

// The LLM totals + weights that fold into a composite ranking. `totals` is keyed
// by each entity's LLM identity (app_key/alias for apps, portal email for users);
// an entity carries that identity as its `llmKey`.
export interface RankBoost {
  totals: Map<string, { spend: number; tokens: number }>;
  boostMax: number;
  costShare: number;
}

// Rank entities by a composite score = log-normalised activity (anchored to the
// section's busiest entity) + an optional additive LLM boost, then take the top
// `limit`. The boost lifts heavier LLM users without ever demoting entities that
// have none (their boost is 0). With no boost — or equal LLM across the section —
// the score is monotonic in activity, so the order and its (active desc, key asc)
// tie-break are identical to a plain activity ranking. Ranking happens across ALL
// entities in the window (names are joined only for the survivors), so an LLM-heavy
// entity can climb into the list, not merely reorder within it.
//
// The spend/token peaks that normalise the boost are taken ONLY over ranking
// candidates, so unrelated proxy identities (aliases/customers that aren't portal
// entities) can't inflate them and shrink every real candidate's boost.
type Ranked = { key: string; active: number; llmKey?: string };
function rankByActivity(entities: Ranked[], limit: number, boost?: RankBoost): Ranked[] {
  let activityPeak = 0;
  let spendPeak = 0;
  let tokenPeak = 0;
  for (const e of entities) {
    if (e.active > activityPeak) activityPeak = e.active;
    const t = boost?.totals.get(e.llmKey ?? e.key);
    if (t) {
      if (t.spend > spendPeak) spendPeak = t.spend;
      if (t.tokens > tokenPeak) tokenPeak = t.tokens;
    }
  }
  // A worst-first heap retains only N scores, while the first pass above still
  // anchors every peak over ALL candidates (not merely the winners).
  const compare = (a: { e: Ranked; score: number }, b: { e: Ranked; score: number }) =>
    b.score - a.score || b.e.active - a.e.active || (a.e.key < b.e.key ? -1 : a.e.key > b.e.key ? 1 : 0);
  const heap: { e: Ranked; score: number }[] = [];
  const cap = Math.max(0, Math.floor(limit));
  if (!cap) return [];
  for (const e of entities) {
    let score = logNorm(e.active, activityPeak);
    const t = boost?.totals.get(e.llmKey ?? e.key);
    if (boost && t) score += compositeBoost(t.spend, t.tokens, spendPeak, tokenPeak, boost.boostMax, boost.costShare);
    const candidate = { e, score };
    if (heap.length < cap) {
      heap.push(candidate);
      let i = heap.length - 1;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (compare(heap[i], heap[parent]) <= 0) break;
        [heap[i], heap[parent]] = [heap[parent], heap[i]]; i = parent;
      }
    } else if (compare(candidate, heap[0]) < 0) {
      heap[0] = candidate;
      let i = 0;
      while (2 * i + 1 < heap.length) {
        let child = 2 * i + 1;
        if (child + 1 < heap.length && compare(heap[child + 1], heap[child]) > 0) child++;
        if (compare(heap[child], heap[i]) <= 0) break;
        [heap[i], heap[child]] = [heap[child], heap[i]]; i = child;
      }
    }
  }
  return heap.sort(compare).map((x) => x.e);
}

// Short-lived activity-only snapshot reused by the first render and lazy LLM
// reranking. Counts cover ALL candidates, not just first-render winners.
export interface DashboardActivitySnapshot {
  appCounts: Map<string, Map<string, number>>;
  userCounts: Map<string, Map<string, number>>;
  appNames: Map<string, string>;
  userNames: Map<string, { email: string; name?: string }>;
}
const dashboardCache = ttlCache<string, DashboardActivitySnapshot>(5000, 2);
const dashboardInflight = new Map<string, Promise<DashboardActivitySnapshot>>();
export function clearDashboardActivityCache(): void { dashboardCache.clear(); dashboardInflight.clear(); }
export function dashboardActivitySnapshot(sinceDay: string): Promise<DashboardActivitySnapshot> {
  const key = `${usageDay(Date.now())}:${sinceDay}`;
  const hit = dashboardCache.get(key);
  if (hit) return Promise.resolve(hit);
  const joined = dashboardInflight.get(key);
  if (joined) return joined;
  const pull = (async () => {
    const grouped = (field: string) => col.usageDaily.aggregate<{ _id: { key: string | ObjectId; day: string }; count: number }>([
      { $match: { day: { $gte: sinceDay } } },
      { $group: { _id: { key: field, day: '$day' }, count: { $sum: 1 } } },
    ]).toArray();
    const [apps, users] = await Promise.all([grouped('$app_key'), grouped('$user_id')]);
    const counts = (rows: typeof apps) => {
      const out = new Map<string, Map<string, number>>();
      for (const row of rows) {
        const id = String(row._id.key);
        let days = out.get(id);
        if (!days) { days = new Map(); out.set(id, days); }
        days.set(row._id.day, row.count);
      }
      return out;
    };
    const appCounts = counts(apps); const userCounts = counts(users);
    const [appDocs, userDocs] = await Promise.all([
      col.apps.find({ key: { $in: [...appCounts.keys()] } }).project({ key: 1, name: 1 }).toArray(),
      col.users.find({ _id: { $in: [...userCounts.keys()].map((id) => new ObjectId(id)) } }).project({ email: 1, name: 1 }).toArray(),
    ]);
    return {
      appCounts, userCounts,
      appNames: new Map(appDocs.map((a) => [a.key, a.name || a.key])),
      userNames: new Map(userDocs.map((u) => [String(u._id), { email: u.email, name: u.name || undefined }])),
    };
  })();
  dashboardInflight.set(key, pull);
  void pull.then((snapshot) => {
    if (dashboardInflight.get(key) === pull) { dashboardCache.set(key, snapshot); dashboardInflight.delete(key); }
  }, () => { if (dashboardInflight.get(key) === pull) dashboardInflight.delete(key); });
  return pull;
}
function windowCount(days: Map<string, number>, since: string): number {
  let n = 0;
  for (const [day, count] of days) if (day >= since) n += count;
  return n;
}

// Apps with the most active users over [sinceDay, today]. Each usageDaily row is
// one (user, app, day), so summing rows per app = total active user-days = the
// window's cumulative DAU. `boost` (optional) folds LLM usage into the ranking
// (keyed by app_key, matching the virtual-key alias). Names are joined in for
// display.
export async function topAppsByActivity(
  sinceDay: string,
  limit: number,
  boost?: RankBoost,
  snapshot?: DashboardActivitySnapshot,
): Promise<AppActivity[]> {
  if (snapshot) {
    const candidates = [...snapshot.appCounts].map(([key, days]) => ({ key, active: windowCount(days, sinceDay) })).filter((e) => e.active > 0);
    return rankByActivity(candidates, limit, boost).map((e) => ({ app_key: e.key, name: snapshot.appNames.get(e.key) || e.key, active: e.active }));
  }
  const rows = await col.usageDaily
    .aggregate<{ _id: string; active: number }>([
      { $match: { day: { $gte: sinceDay } } },
      { $group: { _id: '$app_key', active: { $sum: 1 } } },
    ])
    .toArray();
  const top = rankByActivity(rows.map((r) => ({ key: r._id, active: r.active })), limit, boost);
  const apps = await col.apps.find({ key: { $in: top.map((t) => t.key) } }).project({ key: 1, name: 1 }).toArray();
  const nameByKey = new Map(apps.map((a) => [a.key, (a as { name?: string }).name || a.key]));
  return top.map((t) => ({ app_key: t.key, name: nameByKey.get(t.key) || t.key, active: t.active }));
}

// Most active users over the window (Σ active app-days), with emails joined in.
// `boost` (optional) folds LLM usage into the ranking; its totals are keyed by
// portal EMAIL (the LiteLLM end_user/user field), not the user id, so each
// candidate carries its email as `llmKey`. Emails are joined BEFORE ranking (which
// also drops deleted users up front rather than after the cut).
export async function topUsersByActivity(
  sinceDay: string,
  limit: number,
  boost?: RankBoost,
  snapshot?: DashboardActivitySnapshot,
): Promise<UserActivity[]> {
  if (snapshot) {
    const candidates = [...snapshot.userCounts].flatMap(([key, days]) => {
      const u = snapshot.userNames.get(key); const active = windowCount(days, sinceDay);
      return u && active > 0 ? [{ key, active, llmKey: u.email }] : [];
    });
    return rankByActivity(candidates, limit, boost).map((e) => ({ user_id: e.key, ...snapshot.userNames.get(e.key)!, active: e.active }));
  }
  const rows = await col.usageDaily
    .aggregate<{ _id: ObjectId; active: number }>([
      { $match: { day: { $gte: sinceDay } } },
      { $group: { _id: '$user_id', active: { $sum: 1 } } },
    ])
    .toArray();
  const users = await col.users.find({ _id: { $in: rows.map((r) => r._id) } }).project({ email: 1, name: 1 }).toArray();
  const byId = new Map(users.map((u) => [String(u._id), u as { email: string; name?: string }]));
  const candidates = rows.flatMap((r) => {
    const u = byId.get(String(r._id));
    return u ? [{ key: String(r._id), active: r.active, email: u.email, name: u.name || undefined }] : []; // drop deleted
  });
  const byKey = new Map(candidates.map((c) => [c.key, c]));
  const top = rankByActivity(candidates.map((c) => ({ key: c.key, active: c.active, llmKey: c.email })), limit, boost);
  return top.map((t) => {
    const c = byKey.get(t.key) as { email: string; name?: string; active: number };
    return { user_id: t.key, email: c.email, name: c.name, active: c.active };
  });
}

// ---- Read path: heatmap (per-day intensity) ----

const detailCountCache = ttlCache<string, Map<string, number>>(5000, 64);
const detailCountInflight = new Map<string, Promise<Map<string, number>>>();
async function dailyCounts(match: Record<string, unknown>, sinceDay: string): Promise<Map<string, number>> {
  const key = `${usageDay(Date.now())}:${sinceDay}:${JSON.stringify(match)}`;
  const hit = detailCountCache.get(key);
  if (hit) return new Map(hit);
  const joined = detailCountInflight.get(key);
  if (joined) return new Map(await joined);
  const pull = (async () => {
  const rows = await col.usageDaily
    .aggregate<{ _id: string; count: number }>([
      { $match: { ...match, day: { $gte: sinceDay } } },
      { $group: { _id: '$day', count: { $sum: 1 } } },
    ])
    .toArray();
  return new Map(rows.map((r) => [r._id, r.count]));
  })();
  // Bound retained snapshots. Uncached overflow reads still return honest data.
  if (detailCountInflight.size < 64) detailCountInflight.set(key, pull);
  try {
    const result = await pull;
    detailCountCache.set(key, result);
    return new Map(result);
  } finally {
    if (detailCountInflight.get(key) === pull) detailCountInflight.delete(key);
  }
}

// Per-day count of distinct apps this user touched (heatmap intensity).
export function dailyCountsForUser(userId: ObjectId | string, sinceDay: string): Promise<Map<string, number>> {
  return dailyCounts({ user_id: toOid(userId) }, sinceDay);
}

// Per-day count of distinct users active on this app (heatmap intensity).
export function dailyCountsForApp(appKey: string, sinceDay: string): Promise<Map<string, number>> {
  return dailyCounts({ app_key: appKey }, sinceDay);
}

// Cutoff day for a trailing window of exactly `days` days INCLUDING today. The
// window is [cutoff, today] with an inclusive `day >= cutoff` match, so the
// cutoff is (days-1) back: today plus the previous days-1 = `days` days total —
// the same span buildHeatmap draws. (Using `days` here would reach one day
// older than the grid's leftmost cell, i.e. 31 days for a "30d" label.)
export function heatmapSinceDay(nowMs: number, days: number): string {
  return usageDay(nowMs - (days - 1) * 86_400_000);
}

// ---- Heatmap builder (pure) ----

export interface HeatCell {
  day: string | null; // null = padding cell to align the grid
  count: number;
  intensity: number; // 0-100 along the shading ramp; 0 = no activity
  // LLM overlay — populated only when buildHeatmap is given llmByDay and this day
  // has LLM data. Absent otherwise, so the activity-only render is unchanged.
  spend?: number; // raw USD (tooltip)
  tokens?: number; // raw total tokens (tooltip)
  spendIntensity?: number; // 0-100, same ramp as the green square (spend in cents)
  tokenIntensity?: number; // 0-100, same ramp as the green square (tokens)
}
export interface Heatmap {
  weeks: HeatCell[][]; // each inner array is one week column, Mon..Sun
  max: number; // busiest day in this heatmap (not necessarily the shading anchor)
}

// Floor under the shading scale. Without it a dead window (peak 1-2) would paint
// trivial activity at full intensity; with it, quiet windows stay visibly quiet
// and the scale only stretches once the data outgrows this.
const MIN_SCALE_MAX = 6;

// Position of a day on the shading ramp, 0-100 (0 = no activity, 100 = the
// busiest day the scale is anchored to). The view mixes this percentage between
// two greens, so shading is continuous rather than a handful of buckets — enough
// resolution that neighbouring counts stay tellable apart.
//
// Anchoring to `scaleMax` instead of fixed thresholds lets a heatmap peaking at
// 40 and one peaking at 6 both use the whole ramp. The log keeps the low end
// legible: normalising linearly against a heavy tail would crush 1-5 — where
// most days live — into near-identical shades. count 1 sits at the ramp's light
// end, count === scaleMax at its dark end:
//   scaleMax 40 -> 1:0  2:19  3:30  5:44  10:62  20:81  40:100
//   scaleMax  6 -> 1:0  2:39  3:61  4:77   5:90         6:100
// Log-scaled position of `value` on a 0..1 ramp anchored at `peak` (the section's
// busiest entity/day). The section peak maps to 1, and the log keeps the low end
// legible instead of crushing it against a heavy tail. Values at or below 1, or a
// degenerate peak <= 1, collapse to the ends. Shared by heatmap shading (via
// intensityFor) and the dashboard's composite ranking, so both normalise usage,
// spend and tokens the same way.
export function logNorm(value: number, peak: number): number {
  if (value <= 0) return 0;
  if (peak <= 1 || value >= peak) return 1;
  const t = Math.log(value) / Math.log(peak);
  return t < 0 ? 0 : t; // fractional values (e.g. sub-$1 spend) fall below the ramp
}

function intensityFor(count: number, scaleMax: number): number {
  return Math.round(100 * logNorm(count, scaleMax)); // scaleMax >= MIN_SCALE_MAX
}

// The dashboard LLM ranking boost for one entity: log-normalised spend and tokens
// (each anchored to the section peak), weighted `costShare` toward cost and scaled
// by `boostMax`. Pure and config-free so the route and tests share one definition.
// Zero spend and tokens => 0 (entity never demoted); cost outweighs tokens at equal
// normalised magnitude whenever costShare > 0.5. Spend (USD) is normalised in
// integer cents — as the heatmap does — so sub-dollar totals keep their ordering
// instead of collapsing at the log ramp's low end. See design/llm-usage-plan.md.
export function compositeBoost(
  spend: number,
  tokens: number,
  spendPeak: number,
  tokenPeak: number,
  boostMax: number,
  costShare: number,
): number {
  const cents = Math.round(spend * 100);
  const peakCents = Math.round(spendPeak * 100);
  return boostMax * (costShare * logNorm(cents, peakCents) + (1 - costShare) * logNorm(tokens, tokenPeak));
}

// The weekday of a 'YYYY-MM-DD' label as a Monday-based index (0=Mon..6=Sun) —
// the grid runs Mon..Sun top-to-bottom. tz-independent, so parse as UTC midnight.
function weekdayOf(day: string): number {
  return (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
}

// Build a GitHub-style contribution grid for the trailing `days` calendar days.
//
// `scaleMax` anchors the deepest shade. Pass it to shade a group of heatmaps
// against a shared peak so they stay comparable side by side; omit it and each
// heatmap anchors to its own busiest day. Either way it is floored at
// MIN_SCALE_MAX.
const labelCache = ttlCache<string, string[]>(60_000, 16);

export function buildHeatmap(
  countsByDay: Map<string, number>,
  nowMs: number,
  days: number,
  opts: {
    scaleMax?: number;
    timeZone?: string;
    // LLM overlay. When llmByDay is present, each day it covers also gets the
    // spend/tokens cell fields. Both metrics use the SAME intensityFor ramp as
    // the green square, anchored to the section peak passed here (spend in cents,
    // tokens as-is). Absent => output is byte-identical to the activity-only view.
    llmByDay?: Map<string, { spend: number; totalTokens: number }>;
    llmSpendScaleCents?: number; // peak daily spend across the section, in cents
    llmTokenScale?: number; // peak daily tokens across the section
  } = {},
): Heatmap {
  const timeZone = opts.timeZone ?? config.timezone;
  // Ordered, de-duplicated day labels (dedupe guards DST-transition wobble from
  // the fixed 24h step).
  const labelKey = `${timeZone}:${nowMs}:${days}`;
  let labels = labelCache.get(labelKey);
  if (!labels) {
    labels = [];
    let prev = '';
    for (let i = days - 1; i >= 0; i--) {
      const d = usageDay(nowMs - i * 86_400_000, timeZone);
      if (d !== prev) {
        labels.push(d);
        prev = d;
      }
    }
    labelCache.set(labelKey, labels);
  }

  // Two passes: the shading anchor has to be known before any cell can be shaded.
  const counts = labels.map((d) => countsByDay.get(d) || 0);
  const max = counts.reduce((a, b) => Math.max(a, b), 0);
  const scale = Math.max(opts.scaleMax ?? max, MIN_SCALE_MAX);

  // LLM scales share the green ramp's MIN_SCALE_MAX floor, so log(scale) stays
  // positive and a quiet section doesn't paint trivial usage at full intensity.
  const spendScale = Math.max(opts.llmSpendScaleCents ?? 0, MIN_SCALE_MAX);
  const tokenScale = Math.max(opts.llmTokenScale ?? 0, MIN_SCALE_MAX);

  const cells: HeatCell[] = [];
  for (let i = 0; i < weekdayOf(labels[0]); i++) cells.push({ day: null, count: 0, intensity: 0 });
  labels.forEach((d, i) => {
    const cell: HeatCell = { day: d, count: counts[i], intensity: intensityFor(counts[i], scale) };
    const llm = opts.llmByDay?.get(d);
    if (llm) {
      const cents = Math.round(llm.spend * 100);
      cell.spend = llm.spend;
      cell.tokens = llm.totalTokens;
      cell.spendIntensity = intensityFor(cents, spendScale);
      cell.tokenIntensity = intensityFor(llm.totalTokens, tokenScale);
    }
    cells.push(cell);
  });
  while (cells.length % 7 !== 0) cells.push({ day: null, count: 0, intensity: 0 });

  const weeks: HeatCell[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return { weeks, max };
}
