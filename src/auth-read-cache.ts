import { ttlCache } from './ttl-cache';

/** Bounded single-flight cache. Removing a pending promise is also its write fence:
 * an old completion cannot publish into a newer generation after invalidation. */
export function authReadCache<K, V>(ttlMs: number, maxEntries = 1000, retain: (value: V) => boolean = () => true) {
  const values = ttlCache<K, V>(ttlMs, maxEntries);
  const pending = new Map<K, Promise<V>>();
  return {
    read(key: K, load: () => Promise<V>): Promise<V> {
      const hit = values.get(key);
      if (hit !== undefined) return Promise.resolve(hit);
      const active = pending.get(key);
      if (active) return active;
      // High-cardinality traffic must not grow the pending registry without bound.
      // Overflow reads are deliberately not retained (nor published to the cache).
      if (pending.size >= maxEntries) return load();
      const task = Promise.resolve().then(load).then(value => {
        if (pending.get(key) === task && retain(value)) values.set(key, value);
        return value;
      }).finally(() => {
        if (pending.get(key) === task) pending.delete(key);
      });
      pending.set(key, task);
      return task;
    },
    delete(key: K): void { values.delete(key); pending.delete(key); },
    deleteWhere(predicate: (key: K) => boolean): void {
      values.deleteWhere(predicate);
      for (const key of pending.keys()) if (predicate(key)) pending.delete(key);
    },
    clear(): void { values.clear(); pending.clear(); },
  };
}
