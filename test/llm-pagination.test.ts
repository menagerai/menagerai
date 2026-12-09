import { expect, it, vi } from 'vitest';
import { readSpendPages, SpendPaginationError } from '../src/llm-pagination';

// All provider responses and request IDs in this file are synthetic fixtures.
type Page = Record<string, unknown>;
function provider(count: number, capped = false) {
  return vi.fn(async (page: number): Promise<Page> => {
    const total = capped ? Math.min(count, 10_000) : count;
    return { data: Array.from({ length: Math.max(0, Math.min(1000, count - (page - 1) * 1000)) },
      (_, i) => ({ request_id: `synthetic-${(page - 1) * 1000 + i}`, spend: i })),
      total, total_pages: Math.ceil(total / 1000), page, page_size: 1000, total_is_capped: capped };
  });
}

it.each([1, 999, 1000, 1001, 10_000])('reads exactly the declared pages for %i uncapped rows', async count => {
  const get = provider(count); const rows: Page[] = [];
  await readSpendPages(get, page => rows.push(...page), { maxPages: 50, abort: vi.fn() });
  expect(rows.map(r => r.request_id)).toEqual(Array.from({ length: count }, (_, i) => `synthetic-${i}`));
  expect(get.mock.calls.map(([page]) => page)).toEqual(Array.from({ length: Math.ceil(count / 1000) }, (_, i) => i + 1));
});

it('supports legacy data plus total_pages without requiring request IDs', async () => {
  const get = vi.fn(async (page: number) => ({ data: Array.from({ length: page === 1 ? 1000 : 2 }, () => ({ spend: 1 })), total_pages: 2 }));
  let count = 0;
  await readSpendPages(get, rows => { count += rows.length; }, { maxPages: 2, abort: vi.fn() });
  expect(count).toBe(1002); expect(get).toHaveBeenCalledTimes(2);
});

it.each([[10_001, 11], [11_000, 12], [49_900, 50]])('reads %i capped rows in the minimum %i calls', async (count, calls) => {
  const get = provider(count, true); let received = 0;
  await readSpendPages(get, rows => { received += rows.length; }, { maxPages: calls, abort: vi.fn() });
  expect(received).toBe(count); expect(get).toHaveBeenCalledTimes(calls);
});

it.each([[10_001, true, 10], [3001, false, 3]])('rejects impossible budget immediately after discovery (%i)', async (count, capped, maxPages) => {
  const get = provider(count, capped); const abort = vi.fn(); const consume = vi.fn();
  await expect(readSpendPages(get, consume, { maxPages, abort })).rejects.toBeInstanceOf(SpendPaginationError);
  expect(get).toHaveBeenCalledTimes(1); expect(abort).toHaveBeenCalledTimes(1); expect(consume).not.toHaveBeenCalled();
});

it('fails rather than accepting a full capped tail at the call budget', async () => {
  const get = provider(11_000, true); const abort = vi.fn();
  await expect(readSpendPages(get, () => {}, { maxPages: 11, abort })).rejects.toBeInstanceOf(SpendPaginationError);
  expect(get).toHaveBeenCalledTimes(11); expect(abort).toHaveBeenCalledTimes(1);
});

it.each([
  ['missing data', { data: undefined }], ['non-array data', { data: {} }],
  ['null row', { data: [null] }], ['array row', { data: [[]] }], ['primitive row', { data: [42] }],
  ['oversized page', { data: Array.from({ length: 1001 }, () => ({})) }],
  ...['total', 'total_pages', 'page', 'page_size', 'total_is_capped'].map(key => [`missing ${key}`, { [key]: undefined }]),
  ...[-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', null].map(total => [`invalid total ${total}`, { total }]),
  ['wrong total_pages', { total_pages: 2 }], ['wrong page', { page: 2 }], ['wrong page_size', { page_size: 999 }],
  ['nonboolean cap', { total_is_capped: 'false' }], ['short exact page', { data: [] }],
  ['long exact last page', { total: 0, total_pages: 0 }],
] as [string, Page][])('rejects malformed counted protocol: %s', async (_label, change) => {
  const base = await provider(1)(1); const abort = vi.fn(); const consume = vi.fn();
  await expect(readSpendPages(async () => ({ ...base, ...change }), consume, { maxPages: 50, abort })).rejects.toBeInstanceOf(SpendPaginationError);
  expect(abort).toHaveBeenCalledTimes(1); expect(consume).not.toHaveBeenCalled();
});

it.each([undefined, null, -1, 1.1, '2', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid legacy total_pages %s', async total_pages => {
  await expect(readSpendPages(async () => ({ data: [], total_pages }), () => {}, { maxPages: 50, abort: vi.fn() })).rejects.toBeInstanceOf(SpendPaginationError);
});

it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid call budget %s before fetching', async maxPages => {
  const get = provider(0); const abort = vi.fn();
  await expect(readSpendPages(get, () => {}, { maxPages, abort })).rejects.toBeInstanceOf(SpendPaginationError);
  expect(get).not.toHaveBeenCalled(); expect(abort).toHaveBeenCalledTimes(1);
});

it('rejects capped legacy metadata without a total', async () => {
  await expect(readSpendPages(async () => ({ data: [], total_pages: 0, total_is_capped: true }), () => {}, { maxPages: 50, abort: vi.fn() })).rejects.toBeInstanceOf(SpendPaginationError);
});

it.each(['total', 'total_pages', 'total_is_capped'])('rejects changed %s on later counted pages', async key => {
  const source = provider(2000); const abort = vi.fn();
  await expect(readSpendPages(async page => {
    const result = await source(page);
    if (page === 2) result[key] = key === 'total_is_capped' ? true : key === 'total' ? 1999 : 3;
    return result;
  }, () => {}, { maxPages: 3, abort })).rejects.toBeInstanceOf(SpendPaginationError);
  expect(abort).toHaveBeenCalledTimes(1);
});

it('rejects short pages before the capped lower bound', async () => {
  const source = provider(10_001, true);
  await expect(readSpendPages(async page => ({ ...await source(page), ...(page === 10 ? { data: [] } : {}) }), () => {}, { maxPages: 11, abort: vi.fn() })).rejects.toBeInstanceOf(SpendPaginationError);
});

it('accepts legacy zero pages only when empty', async () => {
  await expect(readSpendPages(async () => ({ data: [], total_pages: 0 }), () => {}, { maxPages: 1, abort: vi.fn() })).resolves.toBeUndefined();
  await expect(readSpendPages(async () => ({ data: [{}], total_pages: 0 }), () => {}, { maxPages: 1, abort: vi.fn() })).rejects.toBeInstanceOf(SpendPaginationError);
});

it('rejects a short legacy page before its declared last page', async () => {
  await expect(readSpendPages(async () => ({ data: [], total_pages: 2 }), () => {}, { maxPages: 2, abort: vi.fn() })).rejects.toBeInstanceOf(SpendPaginationError);
});

it.each([undefined, null, '', '   ', 42])('requires a nonempty string request_id on counted rows: %s', async request_id => {
  const first = await provider(1)(1);
  await expect(readSpendPages(async () => ({ ...first, data: [{ request_id }] }), () => {}, { maxPages: 1, abort: vi.fn() })).rejects.toBeInstanceOf(SpendPaginationError);
});

it.each([false, true])('rejects duplicate IDs within one page (legacy=%s)', async legacy => {
  const response = legacy ? { total_pages: 1 } : { total: 2, total_pages: 1, total_is_capped: false, page: 1, page_size: 1000 };
  await expect(readSpendPages(async () => ({ ...response, data: [{ request_id: 'synthetic-repeat' }, { request_id: 'synthetic-repeat' }] }), () => {}, { maxPages: 1, abort: vi.fn() })).rejects.toBeInstanceOf(SpendPaginationError);
});

it.each([false, true])('rejects duplicate IDs across pages rather than deduplicating (legacy=%s)', async legacy => {
  const source = provider(1001);
  await expect(readSpendPages(async page => {
    const response = await source(page);
    if (page === 2) (response.data as Page[])[0].request_id = 'synthetic-0';
    if (legacy) return { data: response.data, total_pages: 2 };
    return response;
  }, () => {}, { maxPages: 2, abort: vi.fn() })).rejects.toBeInstanceOf(SpendPaginationError);
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function flush() { for (let i = 0; i < 30; i++) await Promise.resolve(); }

it('fills three bounded slots, consumes out-of-order responses in page order, and bounds retained pages', async () => {
  const source = provider(8000); const gates = new Map([2, 3, 4].map(page => [page, deferred()]));
  const started: number[] = []; const consumed: number[] = [];
  let active = 0; let peak = 0; let buffered = 0; let peakBuffered = 0;
  const run = readSpendPages(async page => {
    started.push(page); active++; peak = Math.max(peak, active);
    await gates.get(page)?.promise;
    const response = await source(page); active--;
    buffered++; peakBuffered = Math.max(peakBuffered, buffered);
    return response;
  }, rows => { buffered--; consumed.push(Number(String(rows[0].request_id).slice(10)) / 1000 + 1); }, { maxPages: 8, abort: vi.fn() });
  try {
    await flush(); expect(started).toEqual([1, 2, 3, 4]); expect(peak).toBe(3);
    gates.get(4)!.resolve(); gates.get(3)!.resolve(); await flush();
    expect(started).toEqual([1, 2, 3, 4]); expect(consumed).toEqual([1]);
    gates.get(2)!.resolve(); await run;
    expect(consumed).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(peakBuffered).toBeLessThanOrEqual(3); expect(buffered).toBe(0); expect(active).toBe(0);
  } finally { for (const gate of gates.values()) gate.resolve(); await run; }
});

it('never speculates beyond the capped lower bound and reads its unknown tail serially', async () => {
  const source = provider(12_001, true); const gates = new Map([11, 12].map(page => [page, deferred()]));
  const started: number[] = []; let active = 0; let tailPeak = 0;
  const reached11 = deferred(); const reached12 = deferred();
  const run = readSpendPages(async page => {
    started.push(page); active++; if (page > 11) tailPeak = Math.max(tailPeak, active);
    if (page === 11) reached11.resolve(); if (page === 12) reached12.resolve();
    await gates.get(page)?.promise;
    active--; return source(page);
  }, () => {}, { maxPages: 13, abort: vi.fn() });
  try {
    await reached11.promise; expect(started.at(-1)).toBe(11); expect(started).not.toContain(12);
    gates.get(11)!.resolve(); await reached12.promise; expect(started.at(-1)).toBe(12); expect(started).not.toContain(13);
    gates.get(12)!.resolve(); await run; expect(started.at(-1)).toBe(13); expect(tailPeak).toBe(1);
  } finally { for (const gate of gates.values()) gate.resolve(); await run; }
});

it.each(['fetch', 'validation', 'consume'] as const)('aborts immediately on %s failure, preserves it, and drains every started sibling', async kind => {
  const source = provider(8000); const gates = new Map([2, 3, 4].map(page => [page, deferred()]));
  const primary = new Error(`synthetic-primary-${kind}`); const sibling = new Error('synthetic-aborted-sibling');
  const started: number[] = []; const consumed: string[] = []; let active = 0; let settled = false;
  const abort = vi.fn(() => { gates.get(kind === 'consume' ? 3 : 2)!.reject(sibling); });
  const run = readSpendPages(async page => {
    started.push(page); active++;
    try {
      await gates.get(page)?.promise;
      const response = await source(page);
      return kind === 'validation' && page === 3 ? { ...response, page: 99 } : response;
    } finally { active--; }
  }, rows => {
    const id = String(rows[0].request_id); consumed.push(id);
    if (kind === 'consume' && id === 'synthetic-1000') throw primary;
  }, { maxPages: 8, abort });
  const outcome = run.then(() => { settled = true; return undefined; }, error => { settled = true; return error; });
  try {
    await flush(); expect(started).toEqual([1, 2, 3, 4]);
    if (kind === 'fetch') gates.get(3)!.reject(primary);
    else gates.get(kind === 'consume' ? 2 : 3)!.resolve();
    await flush();
    expect(abort).toHaveBeenCalledTimes(1); expect(settled).toBe(false); expect(active).toBe(1);
    expect(started).toEqual([1, 2, 3, 4]);
    gates.get(4)!.resolve(); const error = await outcome;
    expect(active).toBe(0);
    if (kind === 'validation') { expect(error).toBeInstanceOf(SpendPaginationError); expect(error.message).toMatch(/page index/); }
    else expect(error).toBe(primary);
    expect(consumed).toEqual(kind === 'consume' ? ['synthetic-0', 'synthetic-1000'] : ['synthetic-0']);
  } finally { for (const gate of gates.values()) gate.resolve(); await outcome; }
});

it.each(['fetch', 'consume'] as const)('preserves original %s error if abort itself throws', async kind => {
  const primary = new Error('synthetic-primary'); const abort = vi.fn(() => { throw new Error('synthetic-abort-error'); });
  await expect(readSpendPages(async () => {
    if (kind === 'fetch') throw primary;
    return provider(1)(1);
  }, () => { throw primary; }, { maxPages: 1, abort })).rejects.toBe(primary);
  expect(abort).toHaveBeenCalledTimes(1);
});

it('preserves undefined thrown by a provider while draining aborted siblings', async () => {
  const source = provider(4000); const gate = deferred(); const abort = vi.fn(() => gate.reject(new Error('synthetic-sibling')));
  const get = async (page: number) => {
    if (page === 2) await gate.promise;
    if (page === 3) throw undefined;
    return source(page);
  };
  const outcome = await readSpendPages(get, () => {}, { maxPages: 4, abort }).then(() => 'unexpected success', error => error);
  expect(outcome).toBeUndefined(); expect(abort).toHaveBeenCalledTimes(1);
});

it('stops scheduling the rest of a batch after a synchronous provider failure', async () => {
  const primary = new Error('synthetic-sync-failure'); const source = provider(4000);
  const get = vi.fn((page: number) => {
    if (page === 2) throw primary;
    return source(page);
  });
  await expect(readSpendPages(get, () => {}, { maxPages: 4, abort: vi.fn() })).rejects.toBe(primary);
  expect(get.mock.calls).toEqual([[1], [2]]);
});

it.each([null, undefined, [], 'synthetic-invalid-response', 7])('rejects invalid response envelopes %s', async response => {
  await expect(readSpendPages(async () => response as unknown as Page, () => {}, { maxPages: 1, abort: vi.fn() })).rejects.toBeInstanceOf(SpendPaginationError);
});

it('rejects sparse raw row arrays with a pagination error', async () => {
  const response = await provider(1)(1); response.data = Array(1);
  await expect(readSpendPages(async () => response, () => {}, { maxPages: 1, abort: vi.fn() })).rejects.toBeInstanceOf(SpendPaginationError);
});

it('accepts an exact counted empty result with one call', async () => {
  const get = provider(0); const consume = vi.fn(); const abort = vi.fn();
  await readSpendPages(get, consume, { maxPages: 1, abort });
  expect(get.mock.calls).toEqual([[1]]);
  expect(consume.mock.calls.flat(2)).toEqual([]);
  expect(abort).not.toHaveBeenCalled();
});
