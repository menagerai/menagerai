import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const patched = (version: string) => {
  const [major, minor, patch] = version.split('.').map(Number);
  return major > 7 || (major === 7 && (minor > 8 || (minor === 8 && patch >= 6)));
};

describe('semver dependency security', () => {
  it('keeps all locked semver copies above the GHSA-rfgr-cjwv-66j6 patched floor', () => {
    const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
    const copies = Object.entries(lock.packages).filter(([path]) => /(?:^|\/)node_modules\/semver$/.test(path));
    expect(copies.length).toBeGreaterThan(0);
    for (const [, info] of copies) expect(patched((info as { version: string }).version)).toBe(true);
  });

  it('resolves patched semver through the actual node-abi consumer', () => {
    const consumer = createRequire(require.resolve('node-abi/package.json'));
    const version = JSON.parse(readFileSync(consumer.resolve('semver/package.json'), 'utf8')).version;
    expect(patched(version)).toBe(true);
    const semver = consumer('semver');
    expect(semver.satisfies(process.versions.node, '>=22')).toBe(true);
    expect(semver.satisfies('21.0.0', '>=22')).toBe(false);
    expect(require('node-abi').getAbi(process.versions.node, 'node')).toMatch(/^\d+$/);
  });
});
