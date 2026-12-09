import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { SHUTDOWN_BUDGET_MS } from '../src/shutdown';
it.each([['docker-compose.yml', 'menagerai'], ['demo/docker-compose.yml', 'portal']])('%s gives the import-owning service longer than its total shutdown budget', (file, service) => {
  const text = readFileSync(path.resolve(file), 'utf8');
  const block = text.split(`  ${service}:\n`)[1]?.split(/\n  [A-Za-z_][A-Za-z0-9_-]*:\n/)[0];
  const grace = block?.match(/stop_grace_period:\s*(\d+)s/);
  expect(grace, 'explicit container grace must outlast the worker and DB drain').not.toBeNull();
  expect(Number(grace![1]) * 1000).toBeGreaterThan(SHUTDOWN_BUDGET_MS);
});
