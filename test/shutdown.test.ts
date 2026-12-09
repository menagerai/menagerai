import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { installShutdown } from '../src/shutdown';
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
function runtime() { return Object.assign(new EventEmitter(), { exit: vi.fn() }); }
function gate() { let release!: () => void; const promise = new Promise<void>((r) => { release = r; }); return { promise, release }; }
it('SIGTERM stops admission immediately, drains listeners and jobs, then closes storage exactly once', async () => {
  const proc = runtime(), work = gate(), request = gate(), started = gate();
  const server = createServer(async (_req, res) => { started.release(); await request.promise; res.end('ok'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address() as { port: number };
  const response = fetch(`http://127.0.0.1:${address.port}`, { headers: { Connection: 'close' } }).then((r) => r.text());
  await started.promise;
  const stopWorker = vi.fn(() => work.promise), closeStore = vi.fn(async () => {});
  const shutdown = installShutdown({ servers: [server], stopWorker, closeStore, runtime: proc as any, budgetMs: 1000 });
  proc.emit('SIGTERM'); proc.emit('SIGINT');
  expect(stopWorker).toHaveBeenCalledTimes(1);
  expect(server.listening).toBe(false);
  expect(closeStore).not.toHaveBeenCalled();
  work.release(); await Promise.resolve();
  expect(closeStore).not.toHaveBeenCalled();
  request.release(); expect(await response).toBe('ok');
  await shutdown();
  expect(closeStore).toHaveBeenCalledTimes(1);
  expect(proc.exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(proc.listenerCount('SIGTERM')).toBe(0);
});
it('budget exhaustion forces crash exit without closing storage under live writers', async () => {
  vi.useFakeTimers();
  const proc = runtime(), work = gate(), closeStore = vi.fn(async () => {});
  const stopWorker = vi.fn(() => work.promise);
  const shutdown = installShutdown({ servers: [], stopWorker, closeStore, runtime: proc as any, budgetMs: 50 });
  proc.emit('SIGTERM');
  await vi.advanceTimersByTimeAsync(50);
  expect(proc.exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(closeStore).not.toHaveBeenCalled();
  work.release(); await shutdown();
  expect(closeStore).not.toHaveBeenCalled();
  expect(proc.exit).toHaveBeenCalledTimes(1);
});
