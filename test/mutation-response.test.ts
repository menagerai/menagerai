import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { flash } from '../src/flash';
function app() {
  const a = express();
  a.post('/save', (_req, res) => flash(res, '/admin/users/target', 'flash.rolesUpdated'));
  a.post('/invalid', (_req, res) => flash(res, '/admin/users/target', 'flash.invalidAppKey'));
  return a;
}
describe('progressively enhanced mutation responses', () => {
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
