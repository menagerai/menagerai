import dns from 'node:dns';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
// Exercise the driver's actual seed-list parser without permitting real DNS or DB traffic.
const { parseOptions, resolveSRVRecord } = require(path.join(path.dirname(require.resolve('mongodb')), 'connection_string.js'));
function seed(name: string): void {
  const srv = [{ name, port: 27017, weight: 0, priority: 0 }];
  const absent = Object.assign(new Error('no TXT records'), { code: 'ENODATA' });
  vi.spyOn(dns.promises, 'resolveSrv').mockResolvedValue(srv);
  vi.spyOn(dns.promises, 'resolveTxt').mockRejectedValue(absent);
  // Driver 7 uses the generic resolver through its runtime adapter.
  vi.spyOn(dns.promises, 'resolve').mockImplementation(async (_host: string, type?: string) => {
    if (type === 'SRV') return srv as any;
    throw absent;
  });
}
afterEach(() => vi.restoreAllMocks());
describe('MongoDB driver security compatibility', () => {
  it('rejects an SRV target that could redirect traffic outside the expected domain', async () => {
    seed('attacker.invalid/.example.com');
    await expect(resolveSRVRecord(parseOptions('mongodb+srv://cluster.example.com'))).rejects.toThrow(/DNS|host/i);
  });
  it('retains valid SRV seed discovery', async () => {
    seed('db.example.com');
    const hosts = await resolveSRVRecord(parseOptions('mongodb+srv://cluster.example.com'));
    expect(hosts.map((host: any) => host.toString())).toEqual(['db.example.com:27017']);
  });
  it('declares the patched driver and its supported Node floor', () => {
    const manifest = require('../package.json');
    expect(manifest.dependencies.mongodb).toBe('^7.10.0');
    expect(manifest.engines.node).toBe('>=20.19.0');
  });
});
