// Bounded admission with ordered results. Started work always drains before an
// error escapes, so callers never release a lease while children are still live.
export async function mapBounded<T, R>(items: readonly T[], concurrency: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('Invalid concurrency');
  const results = new Array<R>(items.length);
  let next = 0, failed = false;
  let error: unknown;
  async function worker() {
    while (!failed && next < items.length) {
      const index = next++;
      try { results[index] = await work(items[index], index); }
      catch (err) { failed = true; error ??= err; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (failed) throw error;
  return results;
}
