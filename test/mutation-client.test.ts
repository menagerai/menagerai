import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
const require = createRequire(import.meta.url);
const { routeKind } = require('../public/admin-mutations.js');
describe('safe progressive enhancement admission', () => {
  it('only intercepts field saves, group ordering, and explicit CSV imports', () => {
    expect(routeKind('/admin/users/abc/profile')).toBe('save');
    expect(routeKind('/admin/apps/crm')).toBe('save');
    expect(routeKind('/admin/users/import')).toBe('import');
    expect(routeKind('/admin/app-groups/reorder')).toBe('reorder');
    expect(routeKind('/admin/users/abc/delete')).toBeNull();
    expect(routeKind('/admin/apps/crm/regenerate-secret')).toBeNull();
    expect(routeKind('/logout')).toBeNull();
  });
});
