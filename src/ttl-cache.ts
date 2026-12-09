export function ttlCache<K, V>(ttlMs: number, maxEntries = 1000) {
  // Fixed TTL + delete/reinsert on refresh keeps insertion order in expiry order.
  // Reclaim only an expired prefix: work is amortized O(1), not O(capacity)/set.
  const entries = new Map<K, { value: V; at: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function prune(now = Date.now()): void {
    for (const [key, entry] of entries) {
      if (now - entry.at < ttlMs) break;
      entries.delete(key);
    }
  }
  function schedule(): void {
    if (timer || !entries.size) return;
    const first = entries.values().next().value!;
    timer = setTimeout(() => {
      timer = undefined;
      prune();
      schedule();
    }, Math.min(2_147_483_647, Math.max(1, first.at + ttlMs - Date.now())));
    timer.unref?.(); // idle caches must not keep the process alive
  }
  function stopIfEmpty(): void {
    if (!entries.size && timer) { clearTimeout(timer); timer = undefined; }
  }

  return {
    get size(): number { return entries.size; },
    get(key: K): V | undefined {
      const hit = entries.get(key);
      if (!hit) return undefined;
      if (Date.now() - hit.at >= ttlMs) {
        entries.delete(key);
        stopIfEmpty();
        return undefined;
      }
      return hit.value;
    },
    set(key: K, value: V): void {
      if (ttlMs <= 0 || maxEntries <= 0) return;
      prune();
      entries.delete(key);
      entries.set(key, { value, at: Date.now() });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
      schedule();
    },
    delete(key: K): void { entries.delete(key); stopIfEmpty(); },
    deleteWhere(predicate: (key: K) => boolean): void {
      for (const key of entries.keys()) if (predicate(key)) entries.delete(key);
      stopIfEmpty();
    },
    clear(): void {
      entries.clear();
      stopIfEmpty();
    },
  };
}
