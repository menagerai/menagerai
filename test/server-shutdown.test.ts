import { beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  close: vi.fn(async () => {}), stop: vi.fn(async () => {}), worker: vi.fn(), install: vi.fn(),
  publicServer: {}, gatewayServer: {}, demo: false,
}));
vi.mock('../src/db', () => ({ connect: async () => {}, close: h.close }));
vi.mock('../src/app', () => ({
  buildPublicApp: () => ({ listen: () => h.publicServer }),
  buildGatewayApp: () => ({ listen: () => h.gatewayServer }),
}));
vi.mock('../src/services/import-jobs', () => ({ startImportWorker: h.worker }));
vi.mock('../src/shutdown', () => ({ installShutdown: h.install }));
vi.mock('../src/bootstrap', () => ({ ensureDemoApp: async () => {}, ensureSuperadmin: async () => {} }));
vi.mock('../src/startup', () => ({ runStartupChecks: async () => ({ ok: true }), logStartupProblems: () => {} }));
vi.mock('../src/demo/startup', () => ({ runDemoStartupChecks: () => ({ ok: true }) }));
vi.mock('../src/demo/seed', () => ({ logDemoSecrets: () => {} }));
vi.mock('../src/demo/reset', () => ({ performReset: async () => {} }));
vi.mock('../src/config', () => ({ config: { get demoMode() { return h.demo; } } }));
beforeEach(() => { h.demo = false; vi.resetModules(); h.install.mockClear(); h.worker.mockReset().mockReturnValue(h.stop); });
it.each(['all', 'web', 'gateway'])('%s entrypoint retains all listeners and connects production shutdown to datastore close', async (entry) => {
  await import(`../src/server-${entry}.ts`);
  await vi.waitFor(() => expect(h.install).toHaveBeenCalledTimes(1));
  expect(h.install).toHaveBeenCalledWith(expect.objectContaining({
    servers: entry === 'all' ? [h.publicServer, h.gatewayServer] : entry === 'web' ? [h.publicServer] : [h.gatewayServer],
    closeStore: h.close,
    ...(entry !== 'gateway' ? { stopWorker: h.stop } : {}),
  }));
  expect(h.worker).toHaveBeenCalledTimes(entry === 'gateway' ? 0 : 1);
});
it.each(['all', 'web'])('%s demo entrypoint does not create a production queue poller', async (entry) => {
  h.demo = true;
  await import(`../src/server-${entry}.ts`);
  await vi.waitFor(() => expect(h.install).toHaveBeenCalledTimes(1));
  expect(h.worker).not.toHaveBeenCalled();
  expect(h.install).toHaveBeenCalledWith(expect.objectContaining({
    servers: entry === 'all' ? [h.publicServer, h.gatewayServer] : [h.publicServer],
    closeStore: h.close,
    stopWorker: undefined,
  }));
});
