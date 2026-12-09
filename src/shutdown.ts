import type { Server } from 'node:http';
interface ShutdownOptions {
  servers: Server[];
  stopWorker?: () => Promise<void>;
  closeStore: () => Promise<void>;
  budgetMs?: number;
  runtime?: Pick<NodeJS.Process, 'on' | 'removeListener' | 'exit'>;
}
// One total 30-second budget covers HTTP drain, import drain, and database close.
// Operators must allow longer than this in their container termination grace.
// Timeout is an explicit crash exit: never close storage under a live writer or
// claim a clean checkpoint. Persisted leases then drive crash reconciliation.
export const SHUTDOWN_BUDGET_MS = 30_000;
export function installShutdown(options: ShutdownOptions): () => Promise<void> {
  const runtime = options.runtime ?? process;
  let pending: Promise<void> | undefined;
  let finished = false;
  function detach() {
    runtime.removeListener('SIGTERM', onSignal);
    runtime.removeListener('SIGINT', onSignal);
  }
  function finish(code: number) {
    if (finished) return;
    finished = true;
    detach();
    if (code) options.servers.forEach((server) => server.closeAllConnections());
    runtime.exit(code);
  }
  function shutdown(): Promise<void> {
    if (pending) return pending;
    const timer = setTimeout(() => {
      console.error('Shutdown budget exhausted; exiting for crash recovery');
      finish(1);
    }, options.budgetMs ?? SHUTDOWN_BUDGET_MS);
    // Do not unref: storage must close even after the last listener is gone.
    // Calling the disposer synchronously fences all admission on this signal.
    const draining = options.stopWorker?.() ?? Promise.resolve();
    const listeners = options.servers.map((server) => new Promise<void>((resolve, reject) => {
      server.close((error) => error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
    }));
    pending = Promise.all([draining, ...listeners]).then(async () => {
      if (!finished) await options.closeStore();
      if (!finished) finish(0);
    }).catch(() => {
      console.error('Shutdown failed; exiting for crash recovery');
      finish(1);
    }).finally(() => { clearTimeout(timer); });
    return pending;
  }
  function onSignal() { void shutdown(); }
  runtime.on('SIGTERM', onSignal);
  runtime.on('SIGINT', onSignal);
  return shutdown;
}
