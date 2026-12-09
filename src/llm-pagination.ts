import { createHash } from 'node:crypto';

/**
 * Inclusive sliding windows over a caller-frozen upper bound. Only complete,
 * validated windows may finish; a rejection invalidates all streamed results.
 * Keeps at most three raw pages and global ID strings. The current suffix and
 * expected replay boundary each retain fewer than 1000 ID/hash pairs; no full
 * historical row objects are retained. Replayed requests share the call budget.
 */
export async function readSlidingSpendPages(
  getPage: (page: number, startDate: string) => Promise<Record<string, unknown>>,
  consume: (rows: Record<string, unknown>[]) => void,
  options: { startDate: string; maxPages: number; abort: () => void },
): Promise<void> {
  let failed = false;
  let primary: unknown;
  let pending: Promise<Row[] | undefined>[] = [];
  const recordFailure = (error: unknown): void => {
    if (failed) return;
    failed = true;
    primary = error;
    try { options.abort(); } catch { /* Preserve the primary failure. */ }
  };
  try {
    if (!integer(options.maxPages) || options.maxPages < 1) fail('Invalid page budget');
    if (typeof options.startDate !== 'string' || !Number.isFinite(Date.parse(options.startDate))) fail('Invalid startDate');
    let startDate = options.startDate;
    let calls = 0;
    const ids = new Set<string>();
    let overlap = new Map<string, string>();
    let rebased = false;
    let lastUnique = -Infinity;
    while (true) {
      if (calls >= options.maxPages) fail('Page budget exhausted before EOF');
      const windowIds = new Set<string>();
      const lower = Date.parse(startDate);
      let previous = -Infinity;
      let cohortSecond = -Infinity;
      let cohortSize = 0;
      let cohort = new Map<string, string>();
      let expected: Metadata;
      let required: number;
      let lastLength = 0;
      const validatePage = (response: Row, page: number): Row[] => {
        const rows = validate(response, page, expected, windowIds);
        if (expected.capped || rebased) {
          let prior = lower;
          for (const row of rows) {
            if (typeof row.request_id !== 'string' || row.request_id.trim().length === 0) fail('Invalid request_id in sliding window');
            const timestamp = typeof row.startTime === 'string' ? Date.parse(row.startTime) : NaN;
            if (!Number.isFinite(timestamp) || timestamp < prior) fail('Invalid or unordered startTime');
            prior = timestamp;
          }
        }
        return rows;
      };
      const accept = (rows: Row[]): void => {
        const fresh: Row[] = [];
        for (const row of rows) {
          const id = row.request_id as string | undefined;
          if (expected.capped || rebased) {
            const timestamp = typeof row.startTime === 'string' ? Date.parse(row.startTime) : NaN;
            if (!Number.isFinite(timestamp) || timestamp < lower || timestamp < previous) fail('Invalid or unordered startTime');
            previous = timestamp;
            const second = Math.floor(timestamp / 1000) * 1000;
            if (second !== cohortSecond) {
              cohortSecond = second;
              cohortSize = 0;
              cohort.clear();
            }
            cohortSize = Math.min(PAGE_SIZE, cohortSize + 1);
            if (cohortSize < PAGE_SIZE) cohort.set(id!, fingerprint(row));
            else cohort.clear();
            if (ids.has(id!)) {
              const original = overlap.get(id!);
              if (original === undefined || original !== fingerprint(row)) fail('Duplicate or changed boundary request_id');
              overlap.delete(id!);
              continue;
            }
            if (timestamp < lastUnique) fail('Unordered startTime across windows');
            lastUnique = timestamp;
          } else if (id !== undefined && ids.has(id)) {
            fail('Duplicate request_id across windows');
          }
          if (id !== undefined) ids.add(id);
          fresh.push(row);
        }
        lastLength = rows.length;
        consume(fresh);
      };
      {
        calls++;
        const first = await getPage(1, startDate);
        expected = metadata(first, 1);
        required = expected.capped ? Math.floor(expected.total! / PAGE_SIZE) + 1 : Math.max(1, expected.pages);
        if (required > options.maxPages - calls + 1) fail('Page budget cannot cover the declared minimum');
        accept(validatePage(first, 1));
      }
      for (let page = 2; page <= required; page += 3) {
        pending = Array.from({ length: Math.min(3, required - page + 1) }, async (_, i) => {
          if (failed) return undefined;
          const index = page + i;
          try {
            calls++;
            return validatePage(await getPage(index, startDate), index);
          } catch (error) {
            recordFailure(error);
            return undefined;
          }
        });
        for (const task of pending) {
          const rows = await task;
          if (failed) throw primary;
          accept(rows!);
        }
        pending = [];
      }
      if (overlap.size) fail('Missing expected boundary overlap');
      if (!expected.capped || lastLength < PAGE_SIZE) return;
      if (cohortSecond > lower && cohortSize < PAGE_SIZE) {
        startDate = new Date(cohortSecond).toISOString().replace('.000Z', 'Z');
        overlap = cohort;
        rebased = true;
        continue;
      }
      // Dense ties / no forward second: retain offsets and probe serially.
      for (let page = required + 1; lastLength === PAGE_SIZE; page++) {
        if (calls >= options.maxPages) fail('Page budget exhausted before EOF');
        calls++;
        accept(validatePage(await getPage(page, startDate), page));
      }
      return;
    }
  } catch (error) {
    recordFailure(error);
    await Promise.all(pending);
    throw primary;
  }
}

function fingerprint(row: Row): string {
  // HTTP rows are JSON values; recursively sorting object keys preserves array
  // order and compares every field without retaining complete historical rows.
  return createHash('sha256').update(JSON.stringify(row, (_key, value: unknown) => {
    if (!isRecord(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  })).digest('hex');
}

export class SpendPaginationError extends Error {
  constructor(message: string) { super(message); this.name = 'SpendPaginationError'; }
}

const PAGE_SIZE = 1000;
type Row = Record<string, unknown>;
type Metadata = { total: number | undefined; pages: number; capped: boolean };

function fail(message: string): never { throw new SpendPaginationError(message); }
function isRecord(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function metadata(response: Row, page: number): Metadata {
  if (!isRecord(response)) fail(`Invalid response on page ${page}`);
  const counted = Object.hasOwn(response, 'total');
  if (!integer(response.total_pages)) fail(`Invalid total_pages on page ${page}`);
  // Pre-cap-flag releases return exact totals without this optional field.
  // A supplied field must still be a boolean, and capped traversal needs total.
  if ((Object.hasOwn(response, 'total_is_capped') && typeof response.total_is_capped !== 'boolean')
    || (!counted && response.total_is_capped === true)) {
    fail(`Invalid total_is_capped on page ${page}`);
  }
  if (counted && (!integer(response.total) || response.total_pages !== Math.ceil(response.total / PAGE_SIZE))) {
    fail(`Invalid total on page ${page}`);
  }
  if ((counted || Object.hasOwn(response, 'page')) && response.page !== page) fail(`Incorrect page index ${page}`);
  if ((counted || Object.hasOwn(response, 'page_size')) && response.page_size !== PAGE_SIZE) fail(`Incorrect page_size on page ${page}`);
  return { total: counted ? response.total as number : undefined,
    pages: response.total_pages, capped: response.total_is_capped === true };
}
function validate(response: Row, page: number, expected: Metadata, ids: Set<string>): Row[] {
  const actual = metadata(response, page);
  if (actual.total !== expected.total || actual.pages !== expected.pages || actual.capped !== expected.capped) {
    fail(`Pagination metadata changed on page ${page}`);
  }
  const rows = response.data;
  if (!Array.isArray(rows) || rows.length > PAGE_SIZE) fail(`Invalid rows on page ${page}`);
  const offset = (page - 1) * PAGE_SIZE;
  if (expected.total !== undefined) {
    const minimum = Math.min(PAGE_SIZE, Math.max(0, expected.total - offset + (expected.capped ? 1 : 0)));
    if (expected.capped ? rows.length < minimum : rows.length !== minimum) fail(`Unexpected row count on page ${page}`);
  } else if ((page < expected.pages && rows.length !== PAGE_SIZE) || (expected.pages === 0 && rows.length !== 0)) {
    fail(`Unexpected legacy row count on page ${page}`);
  }
  for (const row of rows) {
    if (!isRecord(row)) fail(`Invalid row on page ${page}`);
    const id = row.request_id;
    if (expected.total !== undefined || Object.hasOwn(row, 'request_id')) {
      if (typeof id !== 'string' || id.trim().length === 0) fail(`Invalid request_id on page ${page}`);
      if (ids.has(id)) fail(`Duplicate request_id on page ${page}`);
      ids.add(id);
    }
  }
  return rows;
}

/**
 * Read fixed-size raw spend pages without treating a capped COUNT as an EOF.
 * Known-necessary pages use batches of at most three; unknown tail pages are
 * serial so a short page never causes a speculative request. Consumption is
 * ordered, with at most three raw pages retained internally (plus ID strings).
 *
 * The caller owns the deadline/AbortController and must discard any accumulated
 * result if this rejects. This is streaming validation, not transactional
 * snapshot isolation; a frozen query upper bound is the caller's responsibility.
 */
export async function readSpendPages(
  getPage: (page: number) => Promise<Record<string, unknown>>,
  consume: (rows: Record<string, unknown>[]) => void,
  options: { maxPages: number; abort: () => void },
): Promise<void> {
  let failed = false;
  let primary: unknown;
  let pending: Promise<Row[] | undefined>[] = [];
  const recordFailure = (error: unknown): void => {
    if (failed) return;
    failed = true;
    primary = error;
    try { options.abort(); } catch { /* Cleanup must not replace the primary failure. */ }
  };
  try {
    if (!integer(options.maxPages) || options.maxPages < 1) fail('Invalid page budget');
    let expected: Metadata;
    let required: number;
    let lastLength: number;
    const ids = new Set<string>();
    {
      const first = await getPage(1);
      expected = metadata(first, 1);
      // floor(total / size) + 1 is ceil((total + 1) / size) without unsafe addition.
      required = expected.capped ? Math.floor(expected.total! / PAGE_SIZE) + 1 : Math.max(1, expected.pages);
      if (required > options.maxPages) fail('Page budget cannot cover the declared minimum');
      const rows = validate(first, 1, expected, ids);
      lastLength = rows.length;
      consume(rows);
    }
    let page = 2;
    // Do not refill slots until this entire batch is consumed: a slow first
    // page cannot leave an unbounded queue of later raw responses in memory.
    for (; page <= required; page += 3) {
      pending = Array.from({ length: Math.min(3, required - page + 1) }, async (_, i) => {
        if (failed) return undefined;
        const index = page + i;
        try {
          return validate(await getPage(index), index, expected, ids);
        } catch (error) {
          recordFailure(error);
          return undefined;
        }
      });
      for (const task of pending) {
        const rows = await task;
        if (failed) throw primary;
        lastLength = rows!.length;
        consume(rows!);
      }
      pending = [];
    }
    page = required + 1;
    while (expected.capped && lastLength === PAGE_SIZE) {
      if (page > options.maxPages) fail('Page budget exhausted before EOF');
      const rows = validate(await getPage(page), page, expected, ids);
      page++;
      lastLength = rows.length;
      consume(rows);
    }
  } catch (error) {
    recordFailure(error);
    // Tasks catch their own failures immediately, so drainage cannot replace
    // the original error with a later aborted-sibling rejection.
    await Promise.all(pending);
    throw primary;
  }
}
