import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { flash } from '../src/flash';
function app() {
  const a = express();
  a.post('/save', (_req, res) => flash(res, '/admin/users/target', 'flash.rolesUpdated'));
  a.post('/invalid', (_req, res) => flash(res, '/admin/users/target', 'flash.invalidAppKey'));
  const accessPreview = { url: '/admin/users/target/access-preview', target: 'userAccessPreview' };
  a.post('/policy', (_req, res) => flash(res, '/admin/users/target', 'flash.rolesUpdated', undefined, undefined, accessPreview));
  a.post('/policy-invalid', (_req, res) => flash(res, '/admin/users/target', 'flash.invalidAppKey', undefined, undefined, accessPreview));
  return a;
}
describe('progressively enhanced mutation responses', () => {
  it('exposes preview metadata only for successful enhanced policy saves, retaining native PRG', async () => {
    const enhanced = await request(app()).post('/policy').set('X-Menagerai-Enhance', '1');
    expect(enhanced.body.accessPreview).toEqual({ url: '/admin/users/target/access-preview', target: 'userAccessPreview' });
    const native = await request(app()).post('/policy');
    expect(native.status).toBe(302); expect(native.headers.location).toMatch(/^\/admin\/users\/target\?msg=/);
    expect(native.headers.location).not.toContain('access-preview');
    const invalid = await request(app()).post('/policy-invalid').set('X-Menagerai-Enhance', '1');
    expect(invalid.status).toBe(400); expect(invalid.body.accessPreview).toBeUndefined();
    expect((await request(app()).post('/save').set('X-Menagerai-Enhance', '1')).body.accessPreview).toBeUndefined();
  });
  it('acknowledges an enhanced save without redirecting through a detail-page GET', async () => {
    const response = await request(app()).post('/save').set('X-Menagerai-Enhance', '1');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, level: 'success', redirect: '/admin/users/target' });
    expect(response.body.message).toBeTruthy();
  });
  it('retains redirect behavior without enhancement and exposes validation failures honestly', async () => {
    expect((await request(app()).post('/save')).status).toBe(302);
    const response = await request(app()).post('/invalid').set('X-Menagerai-Enhance', '1');
    expect(response.status).toBe(400);
    expect(response.body.ok).toBe(false);
  });
});
