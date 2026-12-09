import { expect, it, vi } from 'vitest';
import { readSlidingSpendPages, SpendPaginationError } from '../src/llm-pagination';

type Row = Record<string, unknown>;
const START = '2026-01-01T00:00:00Z';
const epoch = Date.parse(START);
function dataset(count: number, step = 1000): Row[] {
  return Array.from({ length: count }, (_, i) => ({ request_id: `synthetic-${i}`, startTime: new Date(epoch + i * step).toISOString(), spend: i }));
}
function provider(rows: Row[], cap = 10_000) {
  return vi.fn(async (page: number, start: string): Promise<Row> => {
    const filtered = rows.filter(row => Date.parse(row.startTime as string) >= Date.parse(start));
    const total = Math.min(cap, filtered.length);
    return { data: filtered.slice((page - 1) * 1000, page * 1000), total, total_pages: Math.ceil(total / 1000),
      total_is_capped: filtered.length > cap, page, page_size: 1000 };
  });
}

it('finishes a full exact page after rebase without an EOF probe', async () => {
  const rows = dataset(11_999); const get = provider(rows); const seen: Row[] = [];
  await readSlidingSpendPages(get, page => seen.push(...page), { startDate: START, maxPages: 12, abort: vi.fn() });
  expect(seen).toEqual(rows); expect(get).toHaveBeenCalledTimes(12);
  expect(get.mock.calls.at(-1)?.[0]).toBe(1);
});

it('rebases a splittable 999-row suffix cohort and accounts for every replay', async () => {
  const rows = dataset(12_001); const boundary = rows[10_001].startTime as string;
  for (let i = 10_001; i < 11_000; i++) rows[i].startTime = boundary;
  const get = provider(rows); const seen: Row[] = [];
  await readSlidingSpendPages(get, page => seen.push(...page), { startDate: START, maxPages: 13, abort: vi.fn() });
  expect(seen).toEqual(rows); expect(get).toHaveBeenCalledTimes(13);
  expect(get.mock.calls[11]).toEqual([1, boundary.replace('.000Z', 'Z')]);
});

it.each([0, 999, 1000, 9999])('uses floor(total/1000)+1 for capped lower bound %i', async cap => {
  const rows = dataset(2501); const get = provider(rows, cap); const seen: Row[] = [];
  await readSlidingSpendPages(get, page => seen.push(...page), { startDate: START, maxPages: 10, abort: vi.fn() });
  expect(seen).toEqual(rows);
  expect(get.mock.calls.length).toBeLessThanOrEqual(10);
});

it.each([undefined, null, '', 'not-a-date', 42])('rejects malformed capped timestamp %s', async startTime => {
  const source = provider(dataset(10_001)); const abort = vi.fn(); const consume = vi.fn();
  const get = async (page: number, start: string) => {
    const result = await source(page, start);
    (result.data as Row[])[0] = { ...(result.data as Row[])[0], startTime };
    return result;
  };
  await expect(readSlidingSpendPages(get, consume, { startDate: START, maxPages: 20, abort })).rejects.toThrow(/startTime/);
  expect(consume).not.toHaveBeenCalled(); expect(abort).toHaveBeenCalledTimes(1);
});

it.each(['below-lower', 'within-page', 'across-pages', 'rebased-lower'])('rejects %s timestamp disorder', async mode => {
  const source = provider(dataset(12_000));
  const get = async (page: number, start: string) => {
    const result = await source(page, start); const rows = result.data as Row[];
    if (mode === 'below-lower' && page === 1) rows[0] = { ...rows[0], startTime: new Date(epoch - 1).toISOString() };
    if (mode === 'within-page' && page === 1) [rows[0], rows[1]] = [rows[1], rows[0]];
    if (mode === 'across-pages' && page === 2) rows[0] = { ...rows[0], startTime: START };
    if (mode === 'rebased-lower' && start !== START) rows[0] = { ...rows[0], startTime: START };
    return result;
  };
  await expect(readSlidingSpendPages(get, () => {}, { startDate: START, maxPages: 20, abort: vi.fn() })).rejects.toThrow(/startTime/);
});

it.each(['total', 'total_pages', 'page', 'page_size', 'total_is_capped', 'data', 'request_id'])('reuses strict %s validation in later parallel pages', async field => {
  const source = provider(dataset(12_000));
  const get = async (page: number, start: string) => {
    const result = await source(page, start);
    if (page === 3) {
      if (field === 'request_id') (result.data as Row[])[0] = { ...(result.data as Row[])[0], request_id: 'synthetic-0' };
      else result[field] = field === 'data' ? [] : field === 'total_is_capped' ? false : -1;
    }
    return result;
  };
  await expect(readSlidingSpendPages(get, () => {}, { startDate: START, maxPages: 20, abort: vi.fn() })).rejects.toBeInstanceOf(SpendPaginationError);
});

it('preserves the earliest asynchronous failure and drains every started sibling even when abort throws', async () => {
  const source = provider(dataset(12_000));
  const gates = [deferred<Row>(), deferred<Row>(), deferred<Row>()];
  const primary = new Error('synthetic primary'); const abort = vi.fn(() => { throw new Error('abort cleanup'); });
  let settled = false; const consume = vi.fn();
  const get = vi.fn((page: number, start: string) => page === 1 ? source(page, start) : gates[page - 2].promise);
  const result = readSlidingSpendPages(get, consume, { startDate: START, maxPages: 50, abort });
  const outcome = result.then(() => ({ error: undefined }), error => { settled = true; return { error }; });
  await tick();
  gates[1].reject(primary); await tick();
  expect(abort).toHaveBeenCalledTimes(1); expect(settled).toBe(false);
  gates[0].reject(new Error('aborted sibling')); await tick();
  expect(settled).toBe(false);
  gates[2].resolve(await source(4, START));
  expect((await outcome).error).toBe(primary);
  expect(consume).toHaveBeenCalledTimes(1);
  expect(get.mock.calls.map(([page]) => page)).toEqual([1, 2, 3, 4]);
});

it.each([1, 2])('aborts and drains on consume failure at page %i', async failAt => {
  const source = provider(dataset(12_000)); const gate = deferred<Row>();
  const primary = new Error('synthetic consume failure'); const abort = vi.fn(); let consumed = 0; let settled = false;
  const get = vi.fn(async (page: number, start: string) => page === 3 ? gate.promise : source(page, start));
  const result = readSlidingSpendPages(get, () => { if (++consumed === failAt) throw primary; }, { startDate: START, maxPages: 50, abort });
  const outcome = result.then(() => ({ error: undefined }), error => { settled = true; return { error }; });
  await tick(); expect(abort).toHaveBeenCalledTimes(1);
  if (failAt === 2) expect(settled).toBe(false);
  gate.resolve(await source(3, START));
  expect((await outcome).error).toBe(primary);
  expect(get.mock.calls.map(([page]) => page)).toEqual(failAt === 1 ? [1] : [1, 2, 3, 4]);
});

it.each([[49_900, 49], [49_999, 50]])('fails closed for %i unique rows with %i calls when inclusive replay consumes the remaining page capacity', async (count, maxPages) => {
  const get = provider(dataset(count)); const abort = vi.fn();
  await expect(readSlidingSpendPages(get, () => {}, { startDate: START, maxPages, abort })).rejects.toThrow(/budget/);
  expect(get.mock.calls.length).toBeLessThanOrEqual(maxPages);
  expect(abort).toHaveBeenCalledTimes(1);
});

it.each([10_001, 11_000, 12_001])('uses serial EOF tail offsets for %i unsplittable same-second rows', async count => {
  const source = dataset(count, 0); const get = provider(source); const seen: Row[] = [];
  await readSlidingSpendPages(get, rows => seen.push(...rows), { startDate: START, maxPages: 20, abort: vi.fn() });
  expect(seen).toEqual(source);
  expect(get.mock.calls).toEqual(Array.from({ length: Math.floor(count / 1000) + 1 }, (_, i) => [i + 1, START]));
});

it.each([1000, 1500])('retains offsets when the last-second consumed cohort has %i rows', async ties => {
  const rows = dataset(12_001);
  const time = rows[11_000 - ties].startTime;
  for (let i = 11_000 - ties; i < 11_000; i++) rows[i].startTime = time;
  const get = provider(rows); const seen: Row[] = [];
  await readSlidingSpendPages(get, page => seen.push(...page), { startDate: START, maxPages: 13, abort: vi.fn() });
  expect(seen).toEqual(rows);
  expect(get.mock.calls.every(([, start]) => start === START)).toBe(true);
  expect(get).toHaveBeenCalledTimes(13);
});

it('does not rebase to the same second or before a fractional initial lower bound', async () => {
  const start = '2026-01-01T00:00:00.750Z';
  const rows = dataset(11_001, 0).map(row => ({ ...row, startTime: start })); const get = provider(rows); let count = 0;
  await readSlidingSpendPages(get, page => { count += page.length; }, { startDate: start, maxPages: 12, abort: vi.fn() });
  expect(count).toBe(rows.length);
  expect(get.mock.calls.every(([, lower]) => lower === start)).toBe(true);
});

it.each([11, 12])('shares budget %i across windows and rejects instead of partial success', async maxPages => {
  const get = provider(dataset(12_000)); const abort = vi.fn(); let consumed = 0;
  await expect(readSlidingSpendPages(get, rows => { consumed += rows.length; }, { startDate: START, maxPages, abort })).rejects.toThrow(/budget/);
  expect(get).toHaveBeenCalledTimes(maxPages);
  expect(consumed).toBe(11_000); expect(abort).toHaveBeenCalledTimes(1);
});

it('rejects a full dense tail when the shared budget cannot prove EOF', async () => {
  const get = provider(dataset(12_000, 0));
  await expect(readSlidingSpendPages(get, () => {}, { startDate: START, maxPages: 12, abort: vi.fn() })).rejects.toThrow(/budget/);
  expect(get).toHaveBeenCalledTimes(12);
});

it.each([0, -1, 1.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid maxPages %s without fetching', async maxPages => {
  const get = provider([]); const abort = vi.fn();
  await expect(readSlidingSpendPages(get, () => {}, { startDate: START, maxPages, abort })).rejects.toBeInstanceOf(SpendPaginationError);
  expect(get).not.toHaveBeenCalled(); expect(abort).toHaveBeenCalledTimes(1);
});

it.each([false, true])('preflights exact/capped minimum before consume (capped=%s)', async capped => {
  const get = provider(dataset(capped ? 11_000 : 3001)); const consume = vi.fn();
  await expect(readSlidingSpendPages(get, consume, { startDate: START, maxPages: capped ? 10 : 3, abort: vi.fn() })).rejects.toThrow(/minimum/);
  expect(get).toHaveBeenCalledTimes(1); expect(consume).not.toHaveBeenCalled();
});

it.each(['legacy', 'exact-no-flag', 'legacy-false-flag'])('preserves %s metadata without needing timestamps', async mode => {
  const get = vi.fn(async (page: number) => ({
    data: Array.from({ length: page === 1 ? 1000 : 2 }, (_, i) => mode === 'exact-no-flag' ? { request_id: `synthetic-${page}-${i}` } : { spend: 1 }),
    total_pages: 2,
    ...(mode === 'exact-no-flag' ? { total: 1002, page, page_size: 1000 } : {}),
    ...(mode === 'legacy-false-flag' ? { total_is_capped: false } : {}),
  }));
  let received = 0;
  await readSlidingSpendPages(get, page => { received += page.length; }, { startDate: START, maxPages: 2, abort: vi.fn() });
  expect(received).toBe(1002); expect(get).toHaveBeenCalledTimes(2);
});

it('renews three-wide ordered batches after rebasing without retaining/refilling past a blocked prefix', async () => {
  const source = provider(dataset(25_000));
  const gates = [deferred<Row>(), deferred<Row>(), deferred<Row>()];
  let active = 0; let peak = 0; let gatedStart: string | undefined; const consumed: string[] = [];
  const get = vi.fn(async (page: number, start: string) => {
    if (start !== START && gatedStart === undefined) gatedStart = start;
    active++; peak = Math.max(peak, active);
    try { return await (start === gatedStart && page >= 2 && page <= 4 ? gates[page - 2].promise : source(page, start)); }
    finally { active--; }
  });
  const result = readSlidingSpendPages(get, rows => consumed.push(...rows.map(row => row.request_id as string)), { startDate: START, maxPages: 30, abort: vi.fn() });
  await tick(); await tick();
  const rebased = get.mock.calls.find(([page, start]) => page === 1 && start !== START)?.[1];
  expect(rebased).toBeDefined();
  expect(get.mock.calls.slice(-3)).toEqual([2, 3, 4].map(page => [page, rebased]));
  const before = consumed.length;
  gates[2].resolve(await source(4, rebased!)); await tick();
  expect(consumed).toHaveLength(before);
  expect(get.mock.calls.at(-1)?.[0]).toBe(4);
  gates[0].resolve(await source(2, rebased!)); await tick();
  expect(consumed).toHaveLength(before + 1000);
  expect(get.mock.calls.at(-1)?.[0]).toBe(4);
  gates[1].resolve(await source(3, rebased!));
  await result;
  expect(peak).toBe(3);
  expect(consumed).toEqual(Array.from({ length: 25_000 }, (_, i) => `synthetic-${i}`));
});

it('floors a subsecond boundary inclusively and drops only already-consumed identical IDs', async () => {
  const source = dataset(12_000, 10); const get = provider(source); const seen: Row[] = [];
  await readSlidingSpendPages(get, rows => seen.push(...rows), { startDate: START, maxPages: 14, abort: vi.fn() });
  expect(seen).toEqual(source);
  expect(get.mock.calls[11]).toEqual([1, '2026-01-01T00:01:49Z']);
  expect(get).toHaveBeenCalledTimes(13);
});

it.each(['scalar', 'nested', 'extra', 'missing', 'array'] as const)('rejects %s changes anywhere in replayed boundary contents', async change => {
  const rows = dataset(11_002);
  rows[10_999].details = { inner: { a: 1, b: 2 }, list: [1, 2] };
  const source = provider(rows); const abort = vi.fn();
  const get = async (page: number, start: string) => {
    const result = await source(page, start);
    if (start !== START) {
      const replay = structuredClone((result.data as Row[])[0]);
      if (change === 'scalar') replay.spend = -1;
      if (change === 'nested') ((replay.details as Row).inner as Row).b = 3;
      if (change === 'extra') replay.extra = true;
      if (change === 'missing') delete replay.spend;
      if (change === 'array') (replay.details as Row).list = [2, 1];
      (result.data as Row[])[0] = replay;
    }
    return result;
  };
  await expect(readSlidingSpendPages(get, () => {}, { startDate: START, maxPages: 20, abort })).rejects.toThrow(/boundary/);
  expect(abort).toHaveBeenCalledTimes(1);
});

it('compares full boundary JSON independent of nested object key order', async () => {
  const rows = dataset(11_002);
  rows[10_999].details = { a: 1, b: { c: 2, d: [3, { e: 4, f: 5 }] } };
  const source = provider(rows); const seen: Row[] = [];
  const get = async (page: number, start: string) => {
    const result = await source(page, start);
    if (start !== START) {
      const replay = (result.data as Row[])[0];
      (result.data as Row[])[0] = { details: { b: { d: [3, { f: 5, e: 4 }], c: 2 }, a: 1 },
        spend: replay.spend, startTime: replay.startTime, request_id: replay.request_id };
    }
    return result;
  };
  await readSlidingSpendPages(get, page => seen.push(...page), { startDate: START, maxPages: 20, abort: vi.fn() });
  expect(seen).toEqual(rows);
});

it.each(['unexpected', 'missing', 'twice'])('rejects %s replay IDs rather than blanket deduplicating', async change => {
  const source = provider(dataset(11_002));
  const get = async (page: number, start: string) => {
    const result = await source(page, start);
    if (start !== START) {
      const data = result.data as Row[];
      if (change === 'unexpected') data[1] = { ...data[1], request_id: 'synthetic-0' };
      if (change === 'missing') data[0] = { ...data[0], request_id: 'synthetic-replacement' };
      if (change === 'twice') data[1] = { ...data[0] };
    }
    return result;
  };
  await expect(readSlidingSpendPages(get, () => {}, { startDate: START, maxPages: 20, abort: vi.fn() })).rejects.toBeInstanceOf(SpendPaginationError);
});

it.each(['', 'bad-date', undefined, null, 123])('rejects invalid startDate %s before fetching', async startDate => {
  const get = provider([]); const abort = vi.fn();
  await expect(readSlidingSpendPages(get, () => {}, { startDate: startDate as string, maxPages: 50, abort })).rejects.toBeInstanceOf(SpendPaginationError);
  expect(get).not.toHaveBeenCalled(); expect(abort).toHaveBeenCalledTimes(1);
});

it('requires identities even on a legacy exact response after rebasing', async () => {
  const source = provider(dataset(11_002));
  const get = vi.fn(async (page: number, start: string) => {
    const response = await source(page, start);
    if (start === START) return response;
    return { total_pages: 1, data: (response.data as Row[]).map((row, i) => i === 0 ? row : { startTime: row.startTime }) };
  });
  await expect(readSlidingSpendPages(get, () => {}, { startDate: START, maxPages: 20, abort: vi.fn() })).rejects.toBeInstanceOf(SpendPaginationError);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

it('aborts immediately on a later malformed timestamp and drains a blocked earlier sibling', async () => {
  const source = provider(dataset(12_000)); const gate = deferred<Row>(); const abort = vi.fn();
  let settled = false;
  const get = vi.fn(async (page: number, start: string) => {
    if (page === 2) return gate.promise;
    const response = await source(page, start);
    if (page === 3) (response.data as Row[])[0].startTime = 'not-a-date';
    return response;
  });
  const result = readSlidingSpendPages(get, () => {}, { startDate: START, maxPages: 50, abort });
  const check = expect(result).rejects.toBeInstanceOf(SpendPaginationError);
  void result.catch(() => { settled = true; });
  await tick();
  expect(abort).toHaveBeenCalledTimes(1);
  expect(settled).toBe(false);
  gate.resolve(await source(2, START));
  await check;
  expect(get.mock.calls.map(([page]) => page)).toEqual([1, 2, 3, 4]);
});

it('slides dispersed 49,900 rows within 50 total calls and page offsets at most 11', async () => {
  const source = dataset(49_900); const get = provider(source); const seen: Row[] = [];
  await readSlidingSpendPages(get, rows => seen.push(...rows), { startDate: START, maxPages: 50, abort: vi.fn() });
  expect(seen).toEqual(source);
  expect(get).toHaveBeenCalledTimes(50);
  expect(Math.max(...get.mock.calls.map(([page]) => page))).toBe(11);
  expect(new Set(get.mock.calls.map(([, start]) => start)).size).toBe(5);
});

it.each([0, 1, 1000, 1001, 10_000])('reads %i exact rows without EOF probes', async count => {
  const source = dataset(count); const get = provider(source); const seen: Row[] = [];
  await readSlidingSpendPages(get, rows => seen.push(...rows), { startDate: START, maxPages: Math.max(1, Math.ceil(count / 1000)), abort: vi.fn() });
  expect(seen).toEqual(source);
  expect(get.mock.calls).toEqual(Array.from({ length: Math.max(1, Math.ceil(count / 1000)) }, (_, i) => [i + 1, START]));
});
