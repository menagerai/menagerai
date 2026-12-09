import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mutable config so individual tests can flip llmProxyUserKey / vendor. llm.ts
// reads these at call time, so mutation between cases takes effect immediately.
const cfg = vi.hoisted(() => ({
  config: {
    timezone: 'UTC',
    llmProxyVendor: 'litellm',
    llmProxyBaseUrl: 'http://litellm:4000',
    llmProxyMgmtApiKey: 'sk-test',
    llmProxyUserKey: 'end_user',
    llmCacheTtlMs: 60_000,
    llmMaxPages: 50,
    llmTimeoutMs: 60_000,
  },
}));
vi.mock('../src/config', () => cfg);
vi.mock('../src/db', () => ({ col: {} })); // usage.ts (imported transitively) pulls in db

import {
  fetchAppLlmDaily, fetchUserLlmDaily, fetchAllAppLlmTotals, fetchAllUserLlmTotals,
  sumWindow, clearLlmCache, LlmProxyError,
} from '../src/llm';

const SINCE = '2026-09-01';

// Two virtual keys, aliased to portal app keys. Rows are split across two pages
// to exercise the pagination loop.
const KEYS = [
  { token: 'HASH_A', key_alias: 'vividimage' },
  { token: 'HASH_B', key_alias: 'pipeline' },
];
const ROWS = [
  { startTime: '2026-09-10T10:00:00Z', api_key: 'HASH_A', end_user: 'alice@x.com', user: 'u1', spend: 1.0, total_tokens: 100 },
  { startTime: '2026-09-10T12:00:00Z', api_key: 'HASH_A', end_user: 'bob@x.com', user: 'u2', spend: 0.5, total_tokens: 50 },
  { startTime: '2026-09-11T09:00:00Z', api_key: 'HASH_A', end_user: 'alice@x.com', user: 'u1', spend: 2.0, total_tokens: 200 },
  { startTime: '2026-09-11T09:30:00Z', api_key: 'HASH_B', end_user: 'alice@x.com', user: 'u1', spend: 9.0, total_tokens: 900 },
];

// Synthetic non-billable padding makes multi-page fixtures honor the requested
// 1,000-row page size without changing the identity/spend oracle below.
function fullPageUnlessLast(data: typeof ROWS, page: number, totalPages: number) {
  return page >= totalPages ? data : [...data, ...Array(1000 - data.length).fill({
    startTime: '2026-09-10T00:00:00Z', api_key: '', end_user: '', user: '', spend: 0, total_tokens: 0,
  })];
}

function installFetch() {
  const fn = vi.fn(async (url: string, opts: { headers: Record<string, string> }) => {
    // Every call carries the management bearer token.
    expect(opts.headers.Authorization).toBe('Bearer sk-test');
    const u = String(url);
    if (u.includes('/key/list')) {
      return { ok: true, json: async () => ({ keys: KEYS, total_pages: 1 }) } as Response;
    }
    if (u.includes('/spend/logs/v2')) {
      const page = Number(new URL(u).searchParams.get('page'));
      const data = page === 1 ? ROWS.slice(0, 2) : ROWS.slice(2, 4);
      return { ok: true, json: async () => ({ data: fullPageUnlessLast(data, page, 2), page, total_pages: 2 }) } as Response;
    }
    throw new Error(`unexpected url ${u}`);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

beforeEach(() => {
  clearLlmCache();
  cfg.config.llmProxyVendor = 'litellm';
  cfg.config.llmProxyUserKey = 'end_user';
  cfg.config.timezone = 'UTC';
});

describe('fetchAppLlmDaily', () => {
  it('paginates, joins hashed keys to aliases, and buckets by day', async () => {
    const fetchFn = installFetch();
    const rows = await fetchAppLlmDaily('vividimage', SINCE);
    // HASH_A rows only, folded per UTC day, sorted ascending.
    expect(rows).toEqual([
      { day: '2026-09-10', spend: 1.5, totalTokens: 150 },
      { day: '2026-09-11', spend: 2.0, totalTokens: 200 },
    ]);
    // Two spend-log pages + one key/list = 3 calls; the URL and window are built right.
    const urls = fetchFn.mock.calls.map((c) => String(c[0]));
    // start_date is widened one UTC day below sinceDay (2026-09-01 -> 2026-08-31).
    expect(urls.some((u) => u.includes('/spend/logs/v2?start_date=2026-08-31') && u.includes('page=1'))).toBe(true);
    expect(urls.filter((u) => u.includes('/spend/logs/v2')).length).toBe(2);
    expect(urls.some((u) => u.includes('/key/list'))).toBe(true);
  });

  it('uses the supported key-list size limit and preserves spend-log page_size', async () => {
    const fetchFn = installFetch();
    await fetchAppLlmDaily('vividimage', SINCE);
    const urls = fetchFn.mock.calls.map((c) => new URL(String(c[0])));
    const keyUrls = urls.filter((u) => u.pathname === '/key/list');
    expect(keyUrls).toHaveLength(1);
    // LiteLLM validates size in [1, 100]; size=200 returns HTTP 422.
    expect(keyUrls[0].searchParams.get('size')).toBe('100');
    expect(keyUrls[0].searchParams.has('page_size')).toBe(false);
    for (const url of urls.filter((u) => u.pathname === '/spend/logs/v2')) {
      expect(url.searchParams.get('page_size')).toBe('1000');
      expect(url.searchParams.has('size')).toBe(false);
    }
  });

  it('deduplicates concurrent cold-cache loads into a single shared pull', async () => {
    const fetchFn = installFetch();
    // Cold cache, all fired at once — the dashboard's real access pattern.
    await Promise.all([
      fetchAppLlmDaily('vividimage', SINCE),
      fetchAppLlmDaily('pipeline', SINCE),
      fetchUserLlmDaily('alice@x.com', SINCE),
    ]);
    // One shared row pull (2 pages) + one key/list = 3, not 3x that.
    expect(fetchFn.mock.calls.length).toBe(3);
  });

  it('widens the queried UTC range so timezone-boundary rows are not dropped', async () => {
    const fetchFn = installFetch();
    await fetchAppLlmDaily('vividimage', SINCE);
    const spendUrl = fetchFn.mock.calls.map((c) => String(c[0])).find((u) => u.includes('/spend/logs/v2'))!;
    const params = new URL(spendUrl).searchParams;
    expect(params.get('start_date')).toBe('2026-08-31'); // sinceDay - 1 UTC day
    expect(params.get('end_date')! > '2026-08-31').toBe(true); // fixed current UTC timestamp
  });

  it('buckets a UTC-evening row into the next local day for a positive-offset timezone', async () => {
    cfg.config.timezone = 'Asia/Shanghai'; // UTC+8
    global.fetch = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/key/list')) return { ok: true, json: async () => ({ keys: [{ token: 'H', key_alias: 'app1' }], total_pages: 1 }) } as Response;
      // 2026-09-10T16:30Z == 2026-09-11 00:30 in Asia/Shanghai -> local day 2026-09-11.
      return { ok: true, json: async () => ({ data: [{ startTime: '2026-09-10T16:30:00Z', api_key: 'H', end_user: null, user: null, spend: 1, total_tokens: 10 }], page: 1, total_pages: 1 }) } as Response;
    }) as unknown as typeof fetch;
    expect(await fetchAppLlmDaily('app1', '2026-09-01')).toEqual([{ day: '2026-09-11', spend: 1, totalTokens: 10 }]);
  });

  it('loads from a wider loadSinceDay but still buckets to sinceDay', async () => {
    const fetchFn = installFetch();
    // Load a wide window, bucket only from 2026-09-11 onward (drops the 09-10 rows).
    const rows = await fetchAppLlmDaily('vividimage', '2026-09-11', '2026-08-01');
    expect(rows).toEqual([{ day: '2026-09-11', spend: 2.0, totalTokens: 200 }]);
    const spendUrl = fetchFn.mock.calls.map((c) => String(c[0])).find((u) => u.includes('/spend/logs/v2'))!;
    expect(new URL(spendUrl).searchParams.get('start_date')).toBe('2026-07-31'); // loadSinceDay - 1
  });

  it('shares the ranking totals pull when the overlay loads from the same wide window', async () => {
    const fetchFn = installFetch();
    // The dashboard pattern when USAGE_HEATMAP_DAYS < rank window: totals load wide,
    // then the overlay loads from that same wide date — one pull, not two.
    await fetchAllAppLlmTotals('2026-08-01', SINCE);
    await fetchAppLlmDaily('vividimage', '2026-09-05', '2026-08-01');
    expect(fetchFn.mock.calls.length).toBe(3); // 2 spend pages + 1 key/list, shared
  });

  it('returns null when matched rows all predate sinceDay after bucketing', async () => {
    installFetch();
    // vividimage (HASH_A) has rows on 09-10/09-11 only; a later cutoff buckets to
    // empty. Must be null (activity-only), not [] (which would enable the overlay).
    expect(await fetchAppLlmDaily('vividimage', '2026-09-20', '2026-08-01')).toBeNull();
  });

  it('returns null when no virtual key is aliased to the app', async () => {
    installFetch();
    expect(await fetchAppLlmDaily('does-not-exist', SINCE)).toBeNull();
  });

  it('returns null when the feature is off', async () => {
    installFetch();
    cfg.config.llmProxyVendor = '';
    expect(await fetchAppLlmDaily('vividimage', SINCE)).toBeNull();
  });

  it('shares one fetch across calls within the cache window', async () => {
    const fetchFn = installFetch();
    await fetchAppLlmDaily('vividimage', SINCE);
    await fetchAppLlmDaily('pipeline', SINCE);
    // Second app reuses the cached rows + alias map: still just 3 calls total.
    expect(fetchFn.mock.calls.length).toBe(3);
  });

  it('backs off failed shared pulls briefly while keeping the failure visible', async () => {
    vi.useFakeTimers();
    try {
      const failed = vi.fn(async () => { throw new Error('offline'); });
      global.fetch = failed as never;
      await expect(fetchUserLlmDaily('alice@x.com', SINCE)).rejects.toThrow('offline');
      await expect(fetchUserLlmDaily('bob@x.com', SINCE)).rejects.toThrow('offline');
      expect(failed).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      const recovered = installFetch();
      expect(await fetchUserLlmDaily('alice@x.com', SINCE)).not.toBeNull();
      expect(recovered).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('retries failed pulls after the bounded backoff', async () => {
    vi.useFakeTimers();
    global.fetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    await expect(fetchAppLlmDaily('vividimage', SINCE)).rejects.toBeInstanceOf(LlmProxyError);
    await vi.advanceTimersByTimeAsync(1000);
    installFetch();
    expect(await fetchAppLlmDaily('vividimage', SINCE)).not.toBeNull();
    vi.useRealTimers();
  });

  it('wraps a transport failure in LlmProxyError', async () => {
    global.fetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    await expect(fetchAppLlmDaily('vividimage', SINCE)).rejects.toBeInstanceOf(LlmProxyError);
  });
});

describe('bounded spend-log pagination', () => {
  function deferredPages(totalPages: number) {
    const pending = new Map<number, { resolve: (response: Response) => void; reject: (err: Error) => void }>();
    const started: number[] = [];
    const signals = new Map<number, AbortSignal>();
    const fn = vi.fn((url: string, opts: { signal: AbortSignal }) => new Promise<Response>((resolve, reject) => {
      const page = Number(new URL(url).searchParams.get('page'));
      signals.set(page, opts.signal);
      started.push(page);
      pending.set(page, { resolve, reject });
    }));
    global.fetch = fn as unknown as typeof fetch;
    const finish = (page: number, capped = false) => pending.get(page)!.resolve({
      ok: true,
      json: async () => ({ data: fullPageUnlessLast([{ ...ROWS[0], end_user: `page-${page}` }], page, totalPages), total_pages: totalPages, total_is_capped: capped }),
    } as Response);
    return { started, pending, finish, signals };
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cfg.config.llmMaxPages = 50;
    vi.useRealTimers();
  });

  it.each([
    { total: 8, cap: 1, expected: [1] },
    { total: 8, cap: 3, expected: [1] },
    { total: 8, cap: 5, expected: [1] },
    { total: 1, cap: 50, expected: [1] },
  ])('honours maxPages=$cap with total_pages=$total', async ({ total, cap, expected }) => {
    cfg.config.llmMaxPages = cap;
    const pages = deferredPages(total);
    const pull = fetchAllUserLlmTotals(SINCE, SINCE);
    const result = total > cap ? expect(pull).rejects.toThrow(/incomplete/i) : pull;
    for (const page of expected) {
      expect(pages.started).toContain(page);
      pages.finish(page);
      await vi.advanceTimersByTimeAsync(0);
    }
    if (total > cap) await result;
    else expect([...(await pull).keys()]).toEqual(expected.map((page) => `page-${page}`));
    expect(pages.started).toEqual(expected);
  });

  it('stops scheduling on failure and drains started work before allowing a retry', async () => {
    const pages = deferredPages(8);
    const pull = fetchAllUserLlmTotals(SINCE, SINCE);
    let settled = false;
    const failure = expect(pull).rejects.toThrow('page two failed');
    void pull.then(() => { settled = true; }, () => { settled = true; });
    pages.finish(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(pages.started).toEqual([1, 2, 3, 4]);
    pages.pending.get(2)!.reject(new Error('page two failed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(pages.signals.get(3)!.aborted).toBe(true);
    expect(pages.signals.get(4)!.aborted).toBe(true);
    expect(settled).toBe(false);
    const joined = fetchAllUserLlmTotals(SINCE, SINCE);
    const joinedFailure = expect(joined).rejects.toThrow('page two failed');
    expect(pages.started).toEqual([1, 2, 3, 4]);
    pages.finish(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(pages.started).toEqual([1, 2, 3, 4]); // no page 5 after a failed worker
    expect(settled).toBe(false);
    // A second failure must settle too, without hiding the original error.
    pages.pending.get(4)!.reject(new Error('page four failed'));
    await Promise.all([failure, joinedFailure]);
    expect(settled).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    const retry = deferredPages(1);
    const retried = fetchAllUserLlmTotals(SINCE, SINCE);
    expect(retry.started).toEqual([1]); // no partial result was cached
    retry.finish(1);
    expect([...(await retried).keys()]).toEqual(['page-1']);
  });

  it('drains aborted siblings of malformed capped metadata before shared failure and retry', async () => {
    const pages = deferredPages(8);
    const pull = fetchAllUserLlmTotals(SINCE, SINCE);
    const failure = expect(pull).rejects.toThrow(/incomplete.*capped/i);
    let settled = false;
    void pull.then(() => { settled = true; }, () => { settled = true; });
    pages.finish(1);
    await vi.advanceTimersByTimeAsync(0);
    pages.finish(2, true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(pages.started).toEqual([1, 2, 3, 4]);
    expect(pages.signals.get(3)!.aborted).toBe(true);
    expect(pages.signals.get(4)!.aborted).toBe(true);
    expect(settled).toBe(false);
    const joined = expect(fetchUserLlmDaily('page-1', SINCE)).rejects.toThrow(/incomplete.*capped/i);
    pages.finish(3);
    pages.finish(4);
    await Promise.all([failure, joined]);
    expect(pages.started).toEqual([1, 2, 3, 4]);
    await expect(fetchAllUserLlmTotals(SINCE, SINCE)).rejects.toThrow(/incomplete.*capped/i);
    await vi.advanceTimersByTimeAsync(1000);
    const retry = deferredPages(1);
    const retried = fetchAllUserLlmTotals(SINCE, SINCE);
    retry.finish(1);
    expect([...(await retried).keys()]).toEqual(['page-1']);
  });

  it('bounds ordered read-ahead as well as active fetches to three pages', async () => {
    const pages = deferredPages(7);
    const pull = fetchAllUserLlmTotals(SINCE, SINCE);
    expect(pages.started).toEqual([1]);
    pages.finish(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(pages.started).toEqual([1, 2, 3, 4]); // three unresolved requests, not all six
    pages.finish(4);
    await vi.advanceTimersByTimeAsync(0);
    expect(pages.started).toEqual([1, 2, 3, 4]);
    pages.finish(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(pages.started).toEqual([1, 2, 3, 4]);
    pages.finish(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(pages.started).toEqual([1, 2, 3, 4, 5, 6, 7]);
    pages.finish(6);
    await vi.advanceTimersByTimeAsync(0);
    expect(pages.started).toEqual([1, 2, 3, 4, 5, 6, 7]);
    for (const page of [7, 5]) pages.finish(page);
    expect([...(await pull).keys()]).toEqual([1, 2, 3, 4, 5, 6, 7].map((page) => `page-${page}`));
  });
});

describe('pull deadline and cache lifetime', () => {
  // Every proxy call takes `pageMs` (fake time) and honours the abort signal.
  function installSlowFetch(pageMs: number, totalPages: number) {
    const fn = vi.fn((url: string, opts: { signal: AbortSignal }) => new Promise<Response>((resolve, reject) => {
      const u = String(url);
      const body = u.includes('/key/list')
        ? { keys: KEYS, total_pages: 1 }
        : { data: fullPageUnlessLast(ROWS, Number(new URL(u).searchParams.get('page')), totalPages), page: Number(new URL(u).searchParams.get('page')), total_pages: totalPages };
      const t = setTimeout(() => resolve({ ok: true, json: async () => body } as Response), pageMs);
      opts.signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); });
    }));
    global.fetch = fn as unknown as typeof fetch;
    return fn;
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('lets a slow page finish within the total budget', async () => {
    installSlowFetch(6_000, 1); // well past the old 5s per-call limit
    const p = fetchAppLlmDaily('vividimage', SINCE);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await p).not.toBeNull();
  });

  it('bounds the whole pagination, not each page', async () => {
    installSlowFetch(40_000, 2); // page 1 at 40s fits; page 2 would end at 80s > 60s
    const p = fetchAppLlmDaily('vividimage', SINCE);
    const settled = expect(p).rejects.toBeInstanceOf(LlmProxyError);
    await vi.advanceTimersByTimeAsync(60_000);
    await settled;
  });

  it('aborts every concurrent body read at the same total deadline', async () => {
    const startedAt = Date.now();
    const aborted: number[] = [];
    const pages: number[] = [];
    global.fetch = vi.fn(async (url: string, opts: { signal: AbortSignal }) => {
      const page = Number(new URL(url).searchParams.get('page'));
      pages.push(page);
      // Headers arrive immediately; the deadline must also cover res.json().
      return {
        ok: true,
        json: () => new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve({ data: fullPageUnlessLast(ROWS, page, 8), total_pages: 8 }), page === 1 ? 20_000 : 45_000);
          opts.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            aborted.push(Date.now() - startedAt);
            reject(new Error('body aborted'));
          });
        }),
      } as Response;
    }) as unknown as typeof fetch;
    const pull = fetchAllUserLlmTotals(SINCE, SINCE);
    const failure = expect(pull).rejects.toThrow('body aborted');
    let settled = false;
    void pull.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(pages).toEqual([1, 2, 3, 4]);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expect(aborted).toEqual([60_000, 60_000, 60_000]);
    expect(pages).toEqual([1, 2, 3, 4]);
  });

  it('deduplicates a concurrent multi-page pull and expires TTL from completion', async () => {
    const fetchFn = installSlowFetch(20_000, 4);
    const first = fetchUserLlmDaily('alice@x.com', SINCE);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchFn).toHaveBeenCalledTimes(4);
    const joined = fetchUserLlmDaily('bob@x.com', SINCE);
    expect(fetchFn).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(20_000);
    await Promise.all([first, joined]); // completes at 40s; TTL runs through 100s
    await vi.advanceTimersByTimeAsync(59_999);
    await fetchUserLlmDaily('alice@x.com', SINCE);
    expect(fetchFn).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    const refresh = fetchUserLlmDaily('alice@x.com', SINCE);
    expect(fetchFn).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(40_000);
    await refresh;
    expect(fetchFn).toHaveBeenCalledTimes(8);
  });

  it('starts the cache TTL when the pull completes, not when it starts', async () => {
    const fetchFn = installSlowFetch(20_000, 1);
    const p = fetchAppLlmDaily('vividimage', SINCE);
    await vi.advanceTimersByTimeAsync(20_000);
    await p;
    const calls = fetchFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(50_000); // 70s after start, 50s after completion
    await fetchAppLlmDaily('pipeline', SINCE);
    expect(fetchFn.mock.calls.length).toBe(calls); // still cached
  });

  // A pull may outlive the cache TTL (LLM_PROXY_TIMEOUT_MS is set independently
  // of LLM_PROXY_CACHE_TTL_MS). Here: 70s pull vs the 60s TTL.
  describe('when the pull outlives the cache TTL', () => {
    beforeEach(() => { cfg.config.llmTimeoutMs = 90_000; });
    afterEach(() => { cfg.config.llmTimeoutMs = 60_000; });

    it('joins the in-flight pull instead of starting a duplicate', async () => {
      const fetchFn = installSlowFetch(70_000, 1);
      const first = fetchAppLlmDaily('vividimage', SINCE);
      await vi.advanceTimersByTimeAsync(65_000); // past the TTL, pull still running
      const calls = fetchFn.mock.calls.length;
      const second = fetchAppLlmDaily('pipeline', SINCE);
      expect(fetchFn.mock.calls.length).toBe(calls); // no second pull
      await vi.advanceTimersByTimeAsync(75_000); // drain
      await Promise.all([first, second]);
    });

    it('still caches the result for the full TTL from completion', async () => {
      const fetchFn = installSlowFetch(70_000, 1);
      const p = fetchAppLlmDaily('vividimage', SINCE);
      await vi.advanceTimersByTimeAsync(70_000);
      await p;
      const calls = fetchFn.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000); // 100s after start, 30s after completion
      const q = fetchAppLlmDaily('pipeline', SINCE);
      expect(fetchFn.mock.calls.length).toBe(calls); // served from cache
      await vi.advanceTimersByTimeAsync(75_000); // drain
      await q;
    });
  });
});

describe('fetchUserLlmDaily', () => {
  it('matches the portal email against end_user', async () => {
    installFetch();
    const rows = await fetchUserLlmDaily('alice@x.com', SINCE);
    expect(rows).toEqual([
      { day: '2026-09-10', spend: 1.0, totalTokens: 100 },
      { day: '2026-09-11', spend: 11.0, totalTokens: 1100 }, // HASH_A + HASH_B, same user
    ]);
  });

  it('is gated off when LLM_PROXY_USER_KEY is unset', async () => {
    installFetch();
    cfg.config.llmProxyUserKey = '';
    expect(await fetchUserLlmDaily('alice@x.com', SINCE)).toBeNull();
  });

  it('can match against the internal user field instead', async () => {
    installFetch();
    cfg.config.llmProxyUserKey = 'user_id';
    const rows = await fetchUserLlmDaily('u2', SINCE);
    expect(rows).toEqual([{ day: '2026-09-10', spend: 0.5, totalTokens: 50 }]);
  });
});

describe('fetchAllAppLlmTotals / fetchAllUserLlmTotals — composite-ranking material', () => {
  it('totals every app by alias from one cached pull', async () => {
    const fetchFn = installFetch();
    const totals = await fetchAllAppLlmTotals(SINCE, SINCE);
    expect(totals.get('vividimage')).toEqual({ spend: 3.5, tokens: 350 }); // HASH_A r1+r2+r3
    expect(totals.get('pipeline')).toEqual({ spend: 9.0, tokens: 900 }); // HASH_B r4
    // Same 3 calls as a single per-app fetch (2 spend pages + 1 key/list), not per-entity.
    expect(fetchFn.mock.calls.length).toBe(3);
  });

  it('totals every user by end_user', async () => {
    installFetch();
    const totals = await fetchAllUserLlmTotals(SINCE, SINCE);
    expect(totals.get('alice@x.com')).toEqual({ spend: 12.0, tokens: 1200 }); // r1+r3+r4
    expect(totals.get('bob@x.com')).toEqual({ spend: 0.5, tokens: 50 }); // r2
  });

  it('counts only rows within the (narrower) ranking window while loading the wider one', async () => {
    installFetch();
    // Load from SINCE (wide) but only count from 2026-09-11 onward.
    const totals = await fetchAllAppLlmTotals(SINCE, '2026-09-11');
    expect(totals.get('vividimage')).toEqual({ spend: 2.0, tokens: 200 }); // r3 only
    expect(totals.get('pipeline')).toEqual({ spend: 9.0, tokens: 900 }); // r4
  });

  it('is empty when the feature is off / per-user is unset', async () => {
    installFetch();
    cfg.config.llmProxyVendor = '';
    expect((await fetchAllAppLlmTotals(SINCE, SINCE)).size).toBe(0);
    cfg.config.llmProxyVendor = 'litellm';
    cfg.config.llmProxyUserKey = '';
    expect((await fetchAllUserLlmTotals(SINCE, SINCE)).size).toBe(0);
  });
});

describe('completeness guards', () => {
  it.each([1, 2])('rejects malformed capped spend page %s without caching success and retries after backoff', async (cappedPage) => {
    vi.useFakeTimers();
    let capped = true;
    const fetchFn = vi.fn(async (url: string) => {
      if (String(url).includes('/key/list')) return { ok: true, json: async () => ({ keys: KEYS, total_pages: 1 }) } as Response;
      const page = Number(new URL(url).searchParams.get('page'));
      return { ok: true, json: async () => ({ data: fullPageUnlessLast(ROWS, page, cappedPage), total_pages: cappedPage, total_is_capped: capped && page === cappedPage }) } as Response;
    });
    global.fetch = fetchFn as never;
    try {
      await expect(fetchAllUserLlmTotals(SINCE, SINCE)).rejects.toThrow(/incomplete.*capped/i);
      const calls = fetchFn.mock.calls.length;
      await expect(fetchAppLlmDaily('vividimage', SINCE)).rejects.toThrow(/incomplete.*capped/i);
      await expect(fetchUserLlmDaily('alice@x.com', SINCE)).rejects.toThrow(/incomplete.*capped/i);
      expect(fetchFn.mock.calls.filter(([url]) => !String(url).includes('/key/list'))).toHaveLength(cappedPage);
      capped = false;
      await vi.advanceTimersByTimeAsync(1000);
      expect((await fetchAllUserLlmTotals(SINCE, SINCE)).get('alice@x.com')).toEqual({ spend: 12 * cappedPage, tokens: 1200 * cappedPage });
      expect(fetchFn.mock.calls.length).toBeGreaterThan(calls);
      expect(await fetchAppLlmDaily('vividimage', SINCE)).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it('rejects capped alias enumeration rather than publishing partial app totals', async () => {
    cfg.config.llmMaxPages = 1;
    global.fetch = vi.fn(async (url: string) => ({ ok: true, json: async () => String(url).includes('/key/list')
      ? { keys: KEYS, total_pages: 2 } : { data: ROWS, total_pages: 1 } })) as never;
    try { await expect(fetchAllAppLlmTotals(SINCE, SINCE)).rejects.toThrow(/incomplete/i); }
    finally { cfg.config.llmMaxPages = 50; }
  });
  it('rejects oversized source pages even when reported pagination is complete', async () => {
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ data: Array(10_001).fill(ROWS[0]), total_pages: 1 }) })) as never;
    await expect(fetchAllUserLlmTotals(SINCE, SINCE)).rejects.toThrow(/incomplete/i);
  });
  it('rejects oversized key inventories instead of retaining unbounded aliases', async () => {
    global.fetch = vi.fn(async (url: string) => ({ ok: true, json: async () => String(url).includes('/key/list')
      ? { keys: Array.from({ length: 5001 }, (_, i) => ({ token: `hash-${i}`, key_alias: 'vividimage' })), total_pages: 1 }
      : { data: ROWS, total_pages: 1 } })) as never;
    await expect(fetchAllAppLlmTotals(SINCE, SINCE)).rejects.toThrow(/incomplete/i);
  });
  it.each([NaN, -1, 1.5, 'bad', undefined, null, true])('rejects invalid total_pages %s', async (total_pages) => {
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ data: ROWS, total_pages }) })) as never;
    await expect(fetchAllUserLlmTotals(SINCE, SINCE)).rejects.toThrow(/incomplete/i);
  });
});

describe('derived spend snapshots', () => {
  function countDailyVisits() {
    let visits = 0;
    const original = Map.prototype.values;
    const spy = vi.spyOn(Map.prototype, 'values').mockImplementation(function (this: Map<unknown, unknown>) {
      const iterator = original.call(this);
      const next = iterator.next.bind(iterator);
      iterator.next = () => {
        const result = next();
        const value = result.value;
        if (!result.done && value && typeof value === 'object' && 'totalTokens' in value) visits++;
        return result;
      };
      return iterator;
    });
    return { count: () => visits, reset: () => { visits = 0; }, restore: () => spy.mockRestore() };
  }
  it('bounds actual aggregate visits across warm dashboard, user/app cards and details', async () => {
    const data = Array.from({ length: 2000 }, (_, i) => ({
      ...ROWS[0], startTime: `2026-09-${String(10 + i % 10).padStart(2, '0')}T12:00:00Z`,
      api_key: `hash-${Math.floor(i / 10)}`, end_user: `person-${Math.floor(i / 10)}`, spend: 1, total_tokens: 10,
    }));
    global.fetch = vi.fn(async (url: string) => ({ ok: true, json: async () => String(url).includes('/key/list')
      ? { keys: Array.from({ length: 200 }, (_, i) => ({ token: `hash-${i}`, key_alias: `app-${i}` })), total_pages: 1 }
      : { data: data.slice((Number(new URL(String(url)).searchParams.get('page')) - 1) * 1000, Number(new URL(String(url)).searchParams.get('page')) * 1000), total_pages: 2 } })) as never;
    for (const since of [SINCE, '2026-09-15']) {
      await fetchAllUserLlmTotals(SINCE, since);
      await fetchAllAppLlmTotals(SINCE, since);
    }
    const visits = countDailyVisits();
    try {
      for (let card = 0; card < 20; card++) {
        for (const since of [SINCE, '2026-09-15']) {
          expect((await fetchAllUserLlmTotals(SINCE, since)).size).toBe(200);
          expect((await fetchAllAppLlmTotals(SINCE, since)).get('app-199')).toEqual({ spend: since === SINCE ? 10 : 5, tokens: since === SINCE ? 100 : 50 });
        }
        await fetchUserLlmDaily(`person-${card}`, SINCE);
        await fetchAppLlmDaily(`app-${card}`, SINCE);
      }
      // Only the requested identities' 10 daily buckets may be visited, not
      // every identity/day aggregate again for each card's ranking material.
      expect(visits.count()).toBeLessThanOrEqual(400);
    } finally { visits.restore(); }
  });
  it('retains only four LRU windows per identity index and isolates returned mutations', async () => {
    installFetch();
    const windows = [SINCE, '2026-09-10', '2026-09-11', '2026-09-12'];
    for (const since of windows) await fetchAllUserLlmTotals(SINCE, since);
    const visits = countDailyVisits();
    try {
      const own = await fetchAllUserLlmTotals(SINCE, SINCE); // refresh oldest
      own.get('alice@x.com')!.spend = 999;
      own.clear();
      expect((await fetchAllUserLlmTotals(SINCE, SINCE)).get('alice@x.com')!.spend).toBe(12);
      expect(visits.count()).toBe(0);
      await fetchAllUserLlmTotals(SINCE, '2026-09-13'); // evict 09-10
      visits.reset();
      await fetchAllUserLlmTotals(SINCE, SINCE);
      expect(visits.count()).toBe(0);
      await fetchAllUserLlmTotals(SINCE, '2026-09-10');
      expect(visits.count()).toBeGreaterThan(0);
      // Switching the configured identity cannot reuse end_user's totals.
      cfg.config.llmProxyUserKey = 'user_id';
      const internal = await fetchAllUserLlmTotals(SINCE, SINCE);
      expect(internal.has('alice@x.com')).toBe(false);
      expect(internal.get('u1')).toEqual({ spend: 12, tokens: 1200 });
    } finally { visits.restore(); }
  });
  it('invalidates derived app totals when aliases refresh while a wider snapshot is still live', async () => {
    vi.useFakeTimers();
    let alias = 'old-app';
    const fetchFn = vi.fn(async (url: string) => ({ ok: true, json: async () => String(url).includes('/key/list')
      ? { keys: [{ token: 'HASH_A', key_alias: alias }], total_pages: 1 }
      : { data: ROWS, total_pages: 1 } }));
    global.fetch = fetchFn as never;
    try {
      await fetchAllAppLlmTotals(SINCE, SINCE);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await fetchAllAppLlmTotals('2026-08-01', SINCE)).get('old-app')!.spend).toBe(3.5);
      alias = 'new-app';
      await vi.advanceTimersByTimeAsync(30_001);
      const refreshed = await fetchAllAppLlmTotals('2026-08-01', SINCE);
      expect(refreshed.has('old-app')).toBe(false);
      expect(refreshed.get('new-app')).toEqual({ spend: 3.5, tokens: 350 });
      expect(fetchFn.mock.calls.filter(([url]) => String(url).includes('/spend/'))).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });
  it('never reuses derived windows across timezone changes or a local-day rollover', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-12T23:59:50Z'));
    const data = [
      { ...ROWS[0], startTime: '2026-09-11T23:30:00Z', spend: 2 },
      { ...ROWS[0], startTime: '2026-09-13T00:00:00Z', spend: 7 },
    ];
    const fetchFn = vi.fn(async () => ({ ok: true, json: async () => ({ data, total_pages: 1 }) }));
    global.fetch = fetchFn as never;
    try {
      expect((await fetchAllUserLlmTotals(SINCE, '2026-09-12')).size).toBe(0);
      cfg.config.timezone = 'Asia/Shanghai';
      expect((await fetchAllUserLlmTotals(SINCE, '2026-09-12')).get('alice@x.com')!.spend).toBe(9);
      cfg.config.timezone = 'UTC';
      expect((await fetchAllUserLlmTotals(SINCE, '2026-09-12')).size).toBe(0);
      await vi.advanceTimersByTimeAsync(20_000); // still within TTL, new UTC day
      expect((await fetchAllUserLlmTotals(SINCE, '2026-09-12')).get('alice@x.com')!.spend).toBe(7);
      expect(fetchFn).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });
  it('reuses a complete covering window for later narrower detail requests', async () => {
    const fetchFn = installFetch();
    await fetchUserLlmDaily('alice@x.com', '2026-08-01');
    expect(await fetchUserLlmDaily('alice@x.com', '2026-09-11')).toEqual([{ day: '2026-09-11', spend: 11, totalTokens: 1100 }]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
  it('normalizes dates once across user/app cards and rankings', async () => {
    installFetch();
    await fetchUserLlmDaily('alice@x.com', SINCE);
    const parse = vi.spyOn(Date, 'parse');
    try {
      await Promise.all([
        fetchUserLlmDaily('bob@x.com', SINCE), fetchAppLlmDaily('vividimage', SINCE),
        fetchAllUserLlmTotals(SINCE, SINCE), fetchAllAppLlmTotals(SINCE, SINCE),
      ]);
      expect(parse).not.toHaveBeenCalled();
    } finally { parse.mockRestore(); }
  });
});

describe('sumWindow', () => {
  const rows = [
    { day: '2026-09-05', spend: 1.0, totalTokens: 100 },
    { day: '2026-09-10', spend: 2.0, totalTokens: 200 },
    { day: '2026-09-14', spend: 4.0, totalTokens: 400 },
  ];
  it('totals only days within the trailing window', () => {
    expect(sumWindow(rows, '2026-09-10')).toEqual({ spend: 6.0, tokens: 600 });
    expect(sumWindow(rows, '2026-09-01')).toEqual({ spend: 7.0, tokens: 700 });
  });
});
