import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';

const nativeFetch = global.fetch;

const cfg = vi.hoisted(() => ({ config: {
  timezone: 'UTC', llmProxyVendor: 'litellm', llmProxyBaseUrl: 'http://fixture.invalid',
  llmProxyMgmtApiKey: 'synthetic-management', llmProxyUserKey: 'end_user',
  llmCacheTtlMs: 60_000, llmMaxPages: 50, llmTimeoutMs: 60_000,
} }));
vi.mock('../src/config', () => cfg);
vi.mock('../src/db', () => ({ col: {} }));
import { clearLlmCache, fetchAllUserLlmTotals, fetchAllAppLlmTotals, fetchUserLlmDaily } from '../src/llm';

let now: number;
beforeEach(() => {
  clearLlmCache(); now = Date.parse('2026-12-09T12:00:00Z');
  cfg.config.timezone = 'UTC'; cfg.config.llmMaxPages = 50;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

type Row = { request_id: string; startTime: string; api_key: string; end_user: string; user: string; spend: number; total_tokens: number };
function syntheticRows(n: number): Row[] {
  const base = Date.parse('2026-12-01T00:00:00Z');
  return Array.from({ length: n }, (_, i) => ({ request_id: `fixture-${i}`, startTime: new Date(base + i * 1000).toISOString(),
    api_key: 'hash', end_user: 'person@example.test', user: 'owner', spend: 1, total_tokens: 1 }));
}
function provider(rows: Row[], mutate?: (body: Record<string, unknown>, page: number, url: URL) => void) {
  const indexed = rows.map(row => ({ row, ms: Date.parse(row.startTime) })).sort((a, b) => a.ms - b.ms);
  const calls: URL[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const u = new URL(String(input)); calls.push(u);
    if (u.pathname === '/key/list') return new Response(JSON.stringify({ keys: [{ token: 'hash', key_alias: 'fixture-app' }], total_pages: 1 }));
    const date = (s: string) => Date.parse(s.includes('T') ? s : `${s.replace(' ', 'T')}${s.length === 10 ? 'T00:00:00Z' : 'Z'}`);
    // Match the pinned provider wire contract, not JavaScript's broader ISO parser.
    expect(u.searchParams.get('start_date')).toMatch(/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?$/);
    const lo = date(u.searchParams.get('start_date')!); const hi = date(u.searchParams.get('end_date')!);
    const filtered = indexed.filter(r => r.ms >= lo && r.ms <= hi).map(r => r.row);
    const page = Number(u.searchParams.get('page')); const size = Number(u.searchParams.get('page_size'));
    expect(size).toBe(1000);
    const total = Math.min(filtered.length, 10_000);
    const body: Record<string, unknown> = { data: filtered.slice((page - 1) * size, page * size), page, page_size: size,
      total, total_pages: Math.ceil(total / size), total_is_capped: filtered.length > 10_000 };
    mutate?.(body, page, u);
    return new Response(JSON.stringify(body), { status: 200 });
  }));
  return calls;
}

it.each([{ n: 10_001, calls: 11 }, { n: 10_000, calls: 10 }, { n: 11_000, calls: 12 }, { n: 37, calls: 1 }, { n: 0, calls: 1 }, { n: 49_900, calls: 50 }])(
  'obtains complete $n-row totals using only $calls spend calls', async ({ n, calls: expectedCalls }) => {
    const calls = provider(syntheticRows(n));
    await expect(fetchAllUserLlmTotals('2026-12-01', '2026-12-01')).resolves.toEqual(
      n ? new Map([['person@example.test', { spend: n, tokens: n }]]) : new Map(),
    );
    expect(calls).toHaveLength(expectedCalls);
    const windows = new Map<string, number[]>();
    for (const u of calls) {
      const start = u.searchParams.get('start_date')!;
      if (!windows.has(start)) windows.set(start, []);
      windows.get(start)!.push(Number(u.searchParams.get('page')));
    }
    for (const pages of windows.values()) expect(pages).toEqual(Array.from({ length: pages.length }, (_, i) => i + 1));
  },
);

it('slides a complete pull through narrower inclusive windows without replaying totals', async () => {
  const calls = provider(syntheticRows(49_900), () => { now += 50; });
  const totals = await fetchAllUserLlmTotals('2026-12-01', '2026-12-01');
  expect(totals.get('person@example.test')).toEqual({ spend: 49_900, tokens: 49_900 });
  expect(calls).toHaveLength(50);
  expect(new Set(calls.map(u => u.searchParams.get('start_date'))).size).toBeGreaterThan(1);
  expect(new Set(calls.map(u => u.searchParams.get('end_date'))).size).toBe(1);
  expect(Math.max(...calls.map(u => Number(u.searchParams.get('page'))))).toBeLessThanOrEqual(11);
});

it('does not reset the total request budget when sliding to another window', async () => {
  cfg.config.llmMaxPages = 49;
  const calls = provider(syntheticRows(49_900));
  await expect(fetchAllUserLlmTotals('2026-12-01', '2026-12-01')).rejects.toThrow(/incomplete|budget/i);
  expect(calls.length).toBeLessThanOrEqual(49);
  expect(new Set(calls.map(u => u.searchParams.get('start_date'))).size).toBeGreaterThan(1);
  const failedCalls = calls.length;
  await expect(fetchAllUserLlmTotals('2026-12-01', '2026-12-01')).rejects.toThrow();
  expect(calls).toHaveLength(failedCalls);
});

it('rejects changed overlap rows instead of dropping a conflicting charge', async () => {
  let initialStart: string | null = null;
  const calls = provider(syntheticRows(11_000), (body, page, u) => {
    const start = u.searchParams.get('start_date')!;
    initialStart ??= start;
    if (start !== initialStart && page === 1) (body.data as Row[])[0].spend += 1;
  });
  await expect(fetchAllUserLlmTotals('2026-12-01', '2026-12-01')).rejects.toThrow(/overlap|duplicate|changed|consistent/i);
  expect(new Set(calls.map(u => u.searchParams.get('start_date'))).size).toBe(2);
});

it('supports exact-count envelopes from pre-cap-flag LiteLLM releases', async () => {
  // v1.80.0-stable.1 returns total/page/page_size/total_pages, without this flag.
  const calls = provider(syntheticRows(1001), body => { delete body.total_is_capped; });
  expect((await fetchAllUserLlmTotals('2026-12-01', '2026-12-01')).get('person@example.test')).toEqual({ spend: 1001, tokens: 1001 });
  expect(calls).toHaveLength(2);
});

it('aborts and cancels a real streaming HTTP 500 body before releasing the pull', async () => {
  let socketClosed!: () => void;
  const closed = new Promise<void>(resolve => { socketClosed = resolve; });
  const server = createServer((_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.write('{"error":"synthetic unfinished body');
    // Deliberately never end: the caller must release this HTTP connection.
  });
  server.on('connection', socket => socket.once('close', socketClosed));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const originalBase = cfg.config.llmProxyBaseUrl;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback port');
  cfg.config.llmProxyBaseUrl = `http://127.0.0.1:${address.port}`;
  let signal: AbortSignal | undefined;
  let cancellations = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    const response = await nativeFetch(input, init);
    const cancel = response.body!.cancel.bind(response.body);
    vi.spyOn(response.body!, 'cancel').mockImplementation(async reason => { cancellations++; return cancel(reason); });
    return response;
  }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await expect(fetchAllUserLlmTotals('2026-12-01', '2026-12-01')).rejects.toThrow(/500/);
    expect(signal?.aborted).toBe(true);
    expect(cancellations).toBe(1);
    await Promise.race([closed, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('HTTP error connection was not closed')), 1000);
    })]);
  } finally {
    clearTimeout(timer);
    cfg.config.llmProxyBaseUrl = originalBase;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('shares one complete pull across app and user totals and retains exact aliases', async () => {
  const calls = provider(syntheticRows(10_001));
  const [users, apps] = await Promise.all([fetchAllUserLlmTotals('2026-12-01', '2026-12-01'), fetchAllAppLlmTotals('2026-12-01', '2026-12-01')]);
  expect(users.get('person@example.test')).toEqual({ spend: 10_001, tokens: 10_001 });
  expect(apps.get('fixture-app')).toEqual({ spend: 10_001, tokens: 10_001 });
  expect(calls.filter(u => u.pathname === '/spend/logs/v2')).toHaveLength(11);
  expect(calls.filter(u => u.pathname === '/key/list')).toHaveLength(1);
});

it('does not publish a capped snapshot when the call budget ends without EOF', async () => {
  const calls = provider(syntheticRows(11_000)); cfg.config.llmMaxPages = 11;
  await expect(fetchAllUserLlmTotals('2026-12-01', '2026-12-01')).rejects.toThrow(/incomplete|budget/i);
  expect(calls).toHaveLength(11);
});

it('rejects changing tie-order duplicates and retries without reusing partial aggregates', async () => {
  let unstable = true;
  const calls = provider(syntheticRows(10_001), (body, page) => {
    if (unstable && page === 2) (body.data as Row[])[0] = syntheticRows(1)[0];
  });
  await expect(fetchAllUserLlmTotals('2026-12-01', '2026-12-01')).rejects.toThrow(/duplicate|consistent/i);
  const failedCalls = calls.length;
  await expect(fetchAllUserLlmTotals('2026-12-01', '2026-12-01')).rejects.toThrow();
  expect(calls).toHaveLength(failedCalls);
  unstable = false; now += 1001;
  expect((await fetchAllUserLlmTotals('2026-12-01', '2026-12-01')).get('person@example.test')).toEqual({ spend: 10_001, tokens: 10_001 });
});

it('freezes one UTC cutoff while preserving Shanghai day boundaries', async () => {
  cfg.config.timezone = 'Asia/Shanghai';
  const rows = syntheticRows(3);
  rows[0].startTime = '2026-12-01T15:59:59.999Z'; rows[1].startTime = '2026-12-01T16:00:00.000Z';
  rows[2].startTime = '2026-12-09T12:00:00.500Z';
  const calls = provider(rows, () => { now += 5000; });
  expect(await fetchUserLlmDaily('person@example.test', '2026-12-01')).toEqual([
    { day: '2026-12-01', spend: 1, totalTokens: 1 }, { day: '2026-12-02', spend: 1, totalTokens: 1 },
  ]);
  expect(calls[0].searchParams.get('end_date')).toBe('2026-12-09 12:00:00');
  expect(calls[0].searchParams.get('sort_by')).toBe('startTime'); expect(calls[0].searchParams.get('sort_order')).toBe('asc');
});

it('preserves both repeated local-hour requests during the DST fall-back day', async () => {
  cfg.config.timezone = 'America/New_York';
  const rows = syntheticRows(2); rows[0].startTime = '2026-11-01T05:30:00Z'; rows[1].startTime = '2026-11-01T06:30:00Z';
  provider(rows);
  expect(await fetchUserLlmDaily('person@example.test', '2026-10-31')).toEqual([{ day: '2026-11-01', spend: 2, totalTokens: 2 }]);
});
