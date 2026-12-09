import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openSqlite } from '../src/store/sqlite';
import { StoreBackend } from '../src/store/types';
const h = vi.hoisted(() => ({ col: undefined as any }));
vi.mock('../src/db', () => ({ get col() { return h.col; } }));
vi.mock('../src/idp', () => ({ getIdentityProvider: () => ({ name: 'test', provisioning: undefined }), generators: {} }));
import { buildPublicApp } from '../src/app';
import { createSession } from '../src/sessions';
import { config } from '../src/config';
import { startImportWorker } from '../src/services/import-jobs';
import { createApiKey } from '../src/services/apiKeys';
let backend: StoreBackend, cookie: string, stopWorker: () => Promise<void>;
const app = () => buildPublicApp({ mountGateway: false, startup: { ok: true, problems: [], checkedAt: new Date() } });
beforeEach(async () => {
  backend = openSqlite(':memory:'); h.col = backend.col; stopWorker = startImportWorker();
  const user = { email: 'csrf-admin@example.com', name: 'Admin', roles: ['system_admin'], status: 'active' as const, overrides: [], created_at: new Date(), updated_at: new Date() };
  const { insertedId } = await h.col.users.insertOne(user);
  cookie = `${config.session.cookieName}=${await createSession({ ...user, _id: insertedId })}`;
});
afterEach(async () => { await stopWorker(); await backend.close(); });
async function tokenFor(sessionCookie = cookie, path = '/admin/roles') {
  const page = await request(app()).get(path).set('Cookie', sessionCookie);
  expect(page.status).toBe(200);
  expect(page.headers['cache-control']).toBe('no-store');
  const token = page.text.match(/name="csrf-token" content="([a-f0-9]{64})"/)?.[1];
  expect(token).toBeTruthy();
  expect(page.text).not.toContain(sessionCookie.split('=')[1]);
  return token!;
}
describe('real cookie admin CSRF boundary', () => {
  it('renders a session-bound hidden token and accepts native POST/redirect and header POST', async () => {
    const token = await tokenFor();
    const page = await request(app()).get('/admin/roles').set('Cookie', cookie);
    expect(page.text).toContain(`name="_csrf" value="${token}"`);
    expect((await request(app()).post('/admin/roles').set('Cookie', cookie).type('form').send({ key: 'native', name: 'Native', _csrf: token })).status).toBe(302);
    expect(await h.col.roles.findOne({ key: 'native' })).not.toBeNull();
    expect((await request(app()).post('/admin/apps').set('Cookie', cookie).set('X-CSRF-Token', token).set('X-Menagerai-Enhance', '1').type('form').send({ key: 'enhanced', name: 'Enhanced' })).status).toBe(200);
    expect(await h.col.apps.findOne({ key: 'enhanced' })).not.toBeNull();
  });
  it('validates native multipart hidden tokens after bounded upload, before import effects', async () => {
    const token = await tokenFor(cookie, '/admin/users/import');
    const upload = (csrf?: string) => {
      const post = request(app()).post('/admin/users/import').set('Cookie', cookie).field('auto_rule', 'on');
      if (csrf !== undefined) post.field('_csrf', csrf);
      return post.attach('file', Buffer.from('email,name\nimported@example.com,Imported\n'), 'roster.csv');
    };
    expect((await upload()).status).toBe(403);
    expect((await upload('wrong')).status).toBe(403);
    expect(await h.col.emailRules.findOne({ pattern: 'imported@example.com' })).toBeNull();
    expect(await h.col.users.findOne({ email: 'imported@example.com' })).toBeNull();
    expect((await request(app()).post('/admin/users/import').set('Cookie', cookie).set('X-CSRF-Token', 'bad').field('_csrf', token).attach('file', Buffer.alloc(2 * 1024 * 1024 + 1), 'oversized.csv')).status).toBe(403);
    expect((await upload(token)).status).toBe(200);
    expect(await h.col.users.findOne({ email: 'imported@example.com' })).not.toBeNull();
    expect(await h.col.emailRules.findOne({ pattern: 'imported@example.com' })).not.toBeNull();
  });
  it('rejects malformed, wrong and cross-session tokens without throwing or writing', async () => {
    const token = await tokenFor();
    const user = await h.col.users.findOne({ email: 'csrf-admin@example.com' });
    const second = `${config.session.cookieName}=${await createSession(user)}`;
    expect(await tokenFor(second)).not.toBe(token);
    for (const supplied of ['wrong', 'é'.repeat(64), [token, token], { token }]) {
      const response = await request(app()).post('/admin/roles').set('Cookie', cookie).send({ key: 'invalid', name: 'Invalid', _csrf: supplied });
      expect(response.status).toBe(403);
    }
    expect((await request(app()).post('/admin/roles').set('Cookie', second).set('X-CSRF-Token', token).send({ key: 'cross', name: 'Cross' })).status).toBe(403);
    expect((await request(app()).post('/admin/roles').set('X-CSRF-Token', token).send({ key: 'anonymous', name: 'Anonymous' })).status).toBe(401);
    expect((await request(app()).post('/admin/roles').set('Cookie', cookie).set('X-CSRF-Token', 'bad').send({ key: 'header-precedence', name: 'Invalid', _csrf: token })).status).toBe(403);
    expect(await h.col.roles.find().toArray()).toEqual([]);
  });
  it('guards resume before changing the persisted checkpoint and accepts an enhanced token', async () => {
    const user = await h.col.users.findOne({ email: 'csrf-admin@example.com' });
    const now = new Date();
    const job = { key: 'resume-test', actor_user_id: String(user._id), roster: [], options: {}, status: 'paused', processed: 0, active_chunk: false, lease_until: null, result: { counts: {}, problems: [], role: null }, created_at: now, updated_at: now };
    const { insertedId } = await h.col.importJobs.insertOne(job);
    const path = `/admin/import-jobs/${insertedId}/resume`;
    for (const header of [undefined, 'bad']) {
      const post = request(app()).post(path).set('Cookie', cookie);
      if (header) post.set('X-CSRF-Token', header);
      expect((await post).status).toBe(403);
      expect((await h.col.importJobs.findOne({ _id: insertedId })).status).toBe('paused');
    }
    const token = await tokenFor();
    expect((await request(app()).post(path).set('Cookie', cookie).set('X-CSRF-Token', token).set('X-Menagerai-Enhance', '1')).status).toBe(202);
    await stopWorker();
    expect((await h.col.importJobs.findOne({ _id: insertedId })).status).toBe('succeeded');
  });
  it('does not defer arbitrary multipart offboarding mutations', async () => {
    const user = await h.col.users.findOne({ email: 'csrf-admin@example.com' });
    expect((await request(app()).post(`/admin/users/${user._id}/disable`).set('Cookie', cookie).field('irrelevant', 'x')).status).toBe(403);
    expect((await h.col.users.findOne({ _id: user._id })).status).toBe('active');
  });
  it('keeps header-only programmatic admin mutations independent of cookie CSRF', async () => {
    const user = await h.col.users.findOne({ email: 'csrf-admin@example.com' });
    const { secret } = await createApiKey(user._id, 'CSRF compatibility');
    const result = await request(app()).post('/api/admin/roles').set('Authorization', `Bearer ${secret}`).send({ key: 'api-role', name: 'API role' });
    expect(result.status).toBe(200);
    expect(await h.col.roles.findOne({ key: 'api-role' })).not.toBeNull();
  });
  it('accepts enhanced multipart header tokens and preserves import operation identity', async () => {
    const token = await tokenFor();
    const upload = () => request(app()).post('/admin/users/import').set('Cookie', cookie).set('X-CSRF-Token', token).set('X-Menagerai-Enhance', '1').set('Idempotency-Key', 'csrf-operation').field('auto_rule', 'on').attach('file', Buffer.from('email,name\nenhanced-import@example.com,Enhanced\n'), 'enhanced.csv');
    const first = await upload(); expect(first.status).toBe(202);
    await stopWorker();
    const second = await upload(); expect(second.status).toBe(202);
    expect(second.body.id).toBe(first.body.id);
    expect(await h.col.users.findOne({ email: 'enhanced-import@example.com' })).not.toBeNull();
    expect(await h.col.importJobs.find().toArray()).toHaveLength(1);
  });
  it('protects self-service session revocation and renders a native profile token', async () => {
    const user = await h.col.users.findOne({ email: 'csrf-admin@example.com' });
    const other = await createSession(user);
    const path = `/profile/sessions/${other}/revoke`;
    expect((await request(app()).post(path).set('Cookie', cookie).type('form').send({})).status).toBe(403);
    expect((await h.col.sessions.findOne({ _id: other }))?.revoked_at).toBeUndefined();
    const token = await tokenFor(cookie, '/profile');
    const page = await request(app()).get('/profile').set('Cookie', cookie);
    expect(page.text).toContain(`name="_csrf" value="${token}"`);
    expect((await request(app()).post(path).set('Cookie', cookie).type('form').send({ _csrf: token })).status).toBe(302);
    expect((await h.col.sessions.findOne({ _id: other }))?.revoked_at).toBeInstanceOf(Date);
  });
  it('rejects a cookie-authenticated native role creation before any mutation, including same-site origins', async () => {
    const response = await request(app()).post('/admin/roles').set('Cookie', cookie).set('Host', 'portal.example.com').set('Origin', 'https://portal.example.com').type('form').send({ key: 'forged', name: 'Forged' });
    expect(response.status).toBe(403);
    expect(await h.col.roles.findOne({ key: 'forged' })).toBeNull();
  });
});
