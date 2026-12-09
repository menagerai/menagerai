import { config } from './config';
import { usageDay } from './usage';
import { ttlCache } from './ttl-cache';

// All LiteLLM interaction lives here — no vendor logic leaks into routes/views.
// The overlay reads row-level spend logs (GET /spend/logs/v2) and buckets each
// request into the portal's configured timezone via usageDay(), so LLM cells
// follow the exact same 24-hour rhythm as the activity heatmap. Per-app rows are
// grouped by their virtual key's alias (resolved from GET /key/list); per-user
// rows by the LiteLLM field named in LLM_PROXY_USER_KEY (end_user | user_id).
// See design/llm-usage-plan.md for the verified contract and identity mapping.

export interface LlmDailyRow {
  day: string; // 'YYYY-MM-DD' in config.timezone
  spend: number; // USD
  totalTokens: number;
}

// Thrown on timeout or non-2xx. Callers catch it, flag an inline warning, and
// render the activity-only view; the next page load retries.
export class LlmProxyError extends Error {}

export function llmConfigured(): boolean {
  return config.llmProxyVendor === 'litellm' && !!config.llmProxyBaseUrl && !!config.llmProxyMgmtApiKey;
}

// Per-user data additionally requires a field to match the portal email against.
export function llmUserConfigured(): boolean {
  return llmConfigured() && (config.llmProxyUserKey === 'end_user' || config.llmProxyUserKey === 'user_id');
}

interface SpendRow {
  startTime: string;
  api_key: string;
  end_user: string | null;
  user: string | null;
  spend: number;
  total_tokens: number;
}

// A pull in flight is shared by PROMISE, so the many card fetches a cold dashboard
// fires concurrently all await one pull instead of each paginating the proxy
// independently. In-flight pulls live outside the TTL cache (a pull may outlive
// the TTL, since LLM_PROXY_TIMEOUT_MS is set independently); only a successful
// pull enters the cache, stamped at completion so it gets the full TTL. A failed
// pull is retried after a one-second negative-cache backoff; failures never
// masquerade as empty/complete totals and no stale spend is published.
type PullCache<V> = { done: ReturnType<typeof ttlCache<string, Promise<V>>>; inflight: Map<string, Promise<V>>; failed: ReturnType<typeof ttlCache<string, { error: unknown }>> };
function pullCache<V>(maxEntries: number): PullCache<V> {
  return { done: ttlCache<string, Promise<V>>(config.llmCacheTtlMs, maxEntries), inflight: new Map(), failed: ttlCache(1000, maxEntries) };
}
type Index = Map<string, Map<string, LlmDailyRow>>;
interface Snapshot { tokens: Index; endUsers: Index; users: Index }
// Only two normalized windows; no raw history is retained after completion.
const rowCache = pullCache<Snapshot>(2);
// Metadata only (never retains data/promises); bounded alongside the two cached
// and two in-flight windows. A covering pull avoids overlapping history pulls.
const rowWindows: { key: string; since: string; today: string; zone: string }[] = [];
const appIndexes = new WeakMap<Snapshot, { aliases: Map<string, string>; index: Index }>();
const aliasCache = pullCache<Map<string, string>>(1);

function sharedPull<V>(c: PullCache<V>, key: string, pull: () => Promise<V>): Promise<V> {
  const hit = c.done.get(key) ?? c.inflight.get(key);
  if (hit) return hit;
  const failure = c.failed.get(key);
  if (failure) return Promise.reject(failure.error);
  if (c.inflight.size >= 2) return Promise.reject(new LlmProxyError('Analytics pull capacity reached'));
  const p = pull();
  c.inflight.set(key, p);
  // Only if still this pull: clearLlmCache() may have dropped it meanwhile.
  const settle = (ok: boolean, error?: unknown) => {
    if (c.inflight.get(key) !== p) return;
    c.inflight.delete(key);
    if (ok) c.done.set(key, p);
    else c.failed.set(key, { error });
  };
  p.then(() => settle(true), (error) => settle(false, error));
  return p;
}

// `deadline` (epoch ms) is shared by every page of one pull, so the budget
// (config.llmTimeoutMs) bounds the whole pagination, not each request.
async function proxyGet(path: string, deadline: number, parent?: AbortSignal): Promise<Record<string, unknown>> {
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  parent?.addEventListener('abort', abort, { once: true });
  if (parent?.aborted) ctrl.abort();
  const timer = setTimeout(() => ctrl.abort(), Math.max(0, deadline - Date.now()));
  try {
    const res = await fetch(`${config.llmProxyBaseUrl}${path}`, {
      headers: { Authorization: `Bearer ${config.llmProxyMgmtApiKey}` },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new LlmProxyError(`LiteLLM ${path} -> ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof LlmProxyError) throw err;
    throw new LlmProxyError(`LiteLLM ${path} failed: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', abort);
  }
}

// LiteLLM interprets start_date/end_date as UTC calendar days, but we bucket rows
// into the portal timezone. Widen the queried UTC range by a day on each side so
// no row that maps to a local day within [sinceDay, today] is dropped at the UTC
// boundary (e.g. a western timezone's current-local-day rows that land on the next
// UTC date). bucket() then trims to the exact local window.
function shiftUtcDay(day: string, deltaDays: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

// One paginated pull of the raw spend logs for [sinceDay, today], cached (as a
// promise) by window. Bounded by llmMaxPages so a busy proxy can't blow it up.
const MAX_SPEND_ROWS = 10_000;
function pageCount(value: unknown): number {
  const n = value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw new LlmProxyError('Incomplete history: invalid pagination');
  return n;
}
function loadRows(sinceDay: string): Promise<Snapshot> {
  const today = usageDay(Date.now());
  for (const w of rowWindows) {
    if (w.today !== today || w.zone !== config.timezone || w.since > sinceDay) continue;
    const covering = rowCache.done.get(w.key) ?? rowCache.inflight.get(w.key);
    if (covering) return covering;
  }
  const key = `${config.timezone}:${today}:${sinceDay}`;
  if (!rowWindows.some((w) => w.key === key)) {
    rowWindows.push({ key, since: sinceDay, today, zone: config.timezone });
    if (rowWindows.length > 4) rowWindows.shift();
  }
  return sharedPull(rowCache, key, async () => {
    const deadline = Date.now() + config.llmTimeoutMs;
    const startDate = shiftUtcDay(sinceDay, -1);
    const endDate = shiftUtcDay(usageDay(Date.now()), 1);
    const ctrl = new AbortController();
    const getPage = (page: number) => proxyGet(
      `/spend/logs/v2?start_date=${startDate}&end_date=${endDate}&page=${page}&page_size=1000`, deadline, ctrl.signal,
    );
    const first = await getPage(1);
    const pages: SpendRow[][] = [];
    let rowCount = 0;
    const accept = (j: Record<string, unknown>, page: number) => {
      if (j.total_is_capped === true) throw new LlmProxyError('Incomplete spend history: provider total is capped');
      if (!Array.isArray(j.data)) throw new LlmProxyError('Incomplete spend history: missing rows');
      rowCount += j.data.length;
      if (rowCount > MAX_SPEND_ROWS) throw new LlmProxyError('Incomplete spend history: row budget exceeded');
      pages[page - 1] = j.data as SpendRow[];
    };
    accept(first, 1);
    const reportedPages = pageCount(first.total_pages);
    const totalPages = Math.min(reportedPages, config.llmMaxPages);
    let nextPage = 2;
    let failure: unknown;
    const worker = async () => {
      try {
        while (!failure && nextPage <= totalPages) {
          const page = nextPage++;
          const j = await getPage(page);
          accept(j, page);
        }
      } catch (err) {
        failure ??= err;
        ctrl.abort();
      }
    };
    // Await every started worker, even after an error, so the shared pull stays
    // in flight until all old requests drain. No partial rows enter the cache.
    await Promise.all(Array.from({ length: Math.min(3, Math.max(0, totalPages - 1)) }, worker));
    if (failure) throw failure;
    if (reportedPages > config.llmMaxPages) throw new LlmProxyError('Incomplete spend history: page cap reached');
    return normalize(pages.flat(), sinceDay, today);
  });
}

// hashed virtual-key token -> key_alias, so rows (which carry only the hash) can
// be attributed to a portal app_key by alias. Cached as a promise (see above).
function loadAliasMap(): Promise<Map<string, string>> {
  return sharedPull(aliasCache, 'keys', async () => {
    const deadline = Date.now() + config.llmTimeoutMs;
    const map = new Map<string, string>();
    let page = 1;
    let keyCount = 0;
    let totalPages = 1;
    do {
      const j = await proxyGet(`/key/list?page=${page}&size=100&return_full_object=true`, deadline);
      if (!Array.isArray(j.keys)) throw new LlmProxyError('Incomplete alias history: missing keys');
      keyCount += j.keys.length;
      if (keyCount > 5000) throw new LlmProxyError('Incomplete alias history: key budget exceeded');
      for (const k of j.keys as { token?: string; key_alias?: string }[]) {
        if (k.token && k.key_alias) map.set(k.token, k.key_alias);
      }
      totalPages = pageCount(j.total_pages);
      page++;
    } while (page <= totalPages && page <= config.llmMaxPages);
    if (totalPages > config.llmMaxPages) throw new LlmProxyError('Incomplete alias history: page cap reached');
    return map;
  });
}

// Fold each source row exactly once into the identity/day indexes.
function add(index: Index, key: string | null, day: string, spend: number, tokens: number): void {
  if (!key) return;
  let days = index.get(key);
  if (!days) { days = new Map(); index.set(key, days); }
  const r = days.get(day);
  if (r) { r.spend += spend; r.totalTokens += tokens; }
  else days.set(day, { day, spend, totalTokens: tokens });
}
function normalize(rows: SpendRow[], since: string, today: string): Snapshot {
  const snapshot: Snapshot = { tokens: new Map(), endUsers: new Map(), users: new Map() };
  for (const r of rows) {
    const ms = Date.parse(r.startTime);
    if (!Number.isFinite(ms)) continue;
    const day = usageDay(ms);
    if (day < since || day > today) continue;
    const spend = Number(r.spend) || 0;
    const tokens = Number(r.total_tokens) || 0;
    add(snapshot.tokens, r.api_key, day, spend, tokens);
    add(snapshot.endUsers, r.end_user, day, spend, tokens);
    add(snapshot.users, r.user, day, spend, tokens);
  }
  return snapshot;
}
async function appIndex(since: string): Promise<Index> {
  const [rows, aliases] = await Promise.allSettled([loadRows(since), loadAliasMap()]);
  if (rows.status === 'rejected') throw rows.reason;
  if (aliases.status === 'rejected') throw aliases.reason;
  const cached = appIndexes.get(rows.value);
  if (cached?.aliases === aliases.value) return cached.index;
  const index: Index = new Map();
  for (const [token, days] of rows.value.tokens) {
    const key = aliases.value.get(token);
    if (key) for (const r of days.values()) add(index, key, r.day, r.spend, r.totalTokens);
  }
  appIndexes.set(rows.value, { aliases: aliases.value, index });
  return index;
}
async function userIndex(since: string): Promise<Index> {
  const snapshot = await loadRows(since);
  return config.llmProxyUserKey === 'end_user' ? snapshot.endUsers : snapshot.users;
}
function daily(index: Index, key: string, since: string): LlmDailyRow[] | null {
  const rows = [...(index.get(key)?.values() ?? [])].filter((r) => r.day >= since)
    .sort((a, b) => a.day.localeCompare(b.day)).map((r) => ({ ...r }));
  return rows.length ? rows : null;
}
export async function fetchAppLlmDaily(appKey: string, sinceDay: string, loadSinceDay = sinceDay): Promise<LlmDailyRow[] | null> {
  return llmConfigured() ? daily(await appIndex(loadSinceDay), appKey, sinceDay) : null;
}
export async function fetchUserLlmDaily(email: string, sinceDay: string, loadSinceDay = sinceDay): Promise<LlmDailyRow[] | null> {
  return llmUserConfigured() ? daily(await userIndex(loadSinceDay), email, sinceDay) : null;
}
type WindowTotals = Map<string, { spend: number; tokens: number }>;
// Index identity includes the source snapshot, timezone/day and (for apps) alias
// map version. Weak ownership cannot keep evicted snapshots or aliases alive;
// each live index retains at most four derived windows, independent of viewers.
let totalWindows = new WeakMap<Index, Map<string, WindowTotals>>();
function totals(index: Index, since: string): WindowTotals {
  let windows = totalWindows.get(index);
  if (!windows) { windows = new Map(); totalWindows.set(index, windows); }
  let out = windows.get(since);
  if (out) {
    windows.delete(since);
    windows.set(since, out);
  } else {
    out = new Map();
    for (const [key, days] of index) {
      let spend = 0; let tokens = 0; let present = false;
      for (const r of days.values()) if (r.day >= since) { present = true; spend += r.spend; tokens += r.totalTokens; }
      if (present) out.set(key, { spend, tokens });
    }
    windows.set(since, out);
    if (windows.size > 4) windows.delete(windows.keys().next().value!);
  }
  // Preserve caller-owned results: mutation must not poison another viewer.
  // This copies identities only, never walks the underlying daily aggregates.
  return new Map([...out].map(([key, value]) => [key, { ...value }]));
}
export async function fetchAllAppLlmTotals(loadSinceDay: string, windowSinceDay: string): Promise<Map<string, { spend: number; tokens: number }>> {
  return llmConfigured() ? totals(await appIndex(loadSinceDay), windowSinceDay) : new Map();
}
export async function fetchAllUserLlmTotals(loadSinceDay: string, windowSinceDay: string): Promise<Map<string, { spend: number; tokens: number }>> {
  return llmUserConfigured() ? totals(await userIndex(loadSinceDay), windowSinceDay) : new Map();
}

// Totals over a trailing window [sinceDay, today]. Mirrors the activity score's
// two-window shape (recent vs. full).
export function sumWindow(rows: LlmDailyRow[], sinceDay: string): { spend: number; tokens: number } {
  let spend = 0;
  let tokens = 0;
  for (const r of rows) {
    if (r.day >= sinceDay) {
      spend += r.spend;
      tokens += r.totalTokens;
    }
  }
  return { spend, tokens };
}

// Test seam: the module-level caches survive across requests by design, but unit
// tests need a clean slate between cases.
export function clearLlmCache(): void {
  totalWindows = new WeakMap();
  rowWindows.length = 0;
  for (const c of [rowCache, aliasCache]) {
    c.done.clear();
    c.failed.clear();
    c.inflight.clear();
  }
}
