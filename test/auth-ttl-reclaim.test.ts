import { afterEach, expect, it, vi } from 'vitest';
import { ttlCache } from '../src/ttl-cache';

afterEach(() => vi.useRealTimers());
it('reclaims expired entries while idle, without waiting for capacity pressure', () => {
  vi.useFakeTimers();
  const cache = ttlCache<string, number>(100, 10);
  cache.set('old', 1);
  expect((cache as any).size).toBe(1);
  vi.advanceTimersByTime(100);
  expect((cache as any).size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
it('refreshing a key moves its expiration/capacity position behind older entries', () => {
  vi.useFakeTimers();
  const cache = ttlCache<string, number>(100, 2);
  cache.set('a', 1);
  vi.advanceTimersByTime(20);
  cache.set('b', 2);
  vi.advanceTimersByTime(20);
  cache.set('a', 3);
  cache.set('c', 4);
  expect(cache.get('a')).toBe(3);
  expect(cache.get('b')).toBeUndefined();
  vi.advanceTimersByTime(100);
  expect((cache as any).size).toBe(0);
});
it('clear cancels the sole reclaim timer and zero TTL does not retain values', () => {
  vi.useFakeTimers();
  const cache = ttlCache<string, number>(100);
  cache.set('a', 1);
  cache.set('b', 2);
  expect(vi.getTimerCount()).toBe(1);
  cache.clear();
  expect(vi.getTimerCount()).toBe(0);
  const disabled = ttlCache<string, number>(0);
  disabled.set('a', 1);
  expect((disabled as any).size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
