/* Synthetic, offline HTTP acceptance using the compiled production modules. */
const assert = require('node:assert/strict');
process.env.SQLITE_PATH = ':memory:';
process.env.MONGODB_CONN_STR ||= ''; // Fence dotenv from supplying a production URI.
process.env.DEMO_MODE = 'false';
for (const key of ['LOGTO_ISSUER', 'LOGTO_APP_ID', 'LOGTO_APP_SECRET', 'LOGTO_M2M_APP_ID', 'LOGTO_M2M_APP_SECRET', 'LOGTO_MGMT_RESOURCE', 'LLM_PROXY_URL', 'LLM_PROXY_KEY']) process.env[key] = '';
if (process.env.MONGODB_CONN_STR) {
  if (!/^mongodb:\/\/(?:127\.0\.0\.1|localhost|menagerai-perf-mongo)(?::\d+)?\/?$/.test(process.env.MONGODB_CONN_STR)) throw new Error('Smoke tests only admit an isolated local MongoDB');
  process.env.MONGODB_DB = 'menagerai_performance_test_' + require('node:crypto').randomUUID().replace(/-/g, '');
}
process.env.PORTAL_BASE_URL ||= 'http://localhost:3000';
process.env.COOKIE_SECURE = 'false';
process.env.LAUNCHER_RATE_LIMIT_MAX = '2'; // small, explicit synthetic admission budget
const { ObjectId } = require('mongodb');
const db = require('../dist/db');
const { buildPublicApp, buildGatewayApp } = require('../dist/app');
const { createSession } = require('../dist/sessions');
const { performance } = require('node:perf_hooks');
async function listen(app) { return new Promise((resolve) => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); }); }
async function close(server) { if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } }
(async () => {
  let web, gateway;
  try {
    await db.connect();
    const id = new ObjectId(), now = new Date();
    const user = { _id: id, email: 'admin@example.test', name: 'Synthetic administrator', status: 'active', source: 'manual', roles: ['system_admin'], app_overrides: [], created_at: now, updated_at: now };
    await db.col.users.insertOne(user);
    await db.col.roles.insertOne({ key: 'system_admin', name: 'Admin', grants: [{ app: 'sample' }], created_at: now, updated_at: now });
    await db.col.apps.insertOne({ key: 'sample', name: 'Sample', status: 'active', auth_mode: 'proxy', public_paths: [{ method: 'GET', pattern: '/public' }], proxy_secret: 'synthetic-only', created_at: now, updated_at: now });
    await db.col.emailRules.insertOne({ type: 'domain', pattern: 'example.test', status: 'active', created_at: now });
    const sid = await createSession(user), cookie = 'menagerai_session=' + sid;
    web = await listen(buildPublicApp({ mountGateway: false, startup: { ok: true, problems: [], checkedAt: now } }));
    gateway = await listen(buildGatewayApp());
    const base = 'http://127.0.0.1:' + web.address().port;
    const verify = 'http://127.0.0.1:' + gateway.address().port + '/gateway/verify';
    const timings = {}; let csrfToken;
    async function get(path) {
      const start = performance.now();
      const response = await fetch(base + path, { headers: { Cookie: cookie, Connection: 'close' }, redirect: 'manual' });
      assert.equal(response.status, 200, path);
      const text = await response.text(); assert.ok(text.length > 0);
      const token = /<meta name="csrf-token" content="([a-f0-9]{64})"/.exec(text);
      if (token) csrfToken = token[1];
      timings[path] = Math.round((performance.now() - start) * 100) / 100;
    }
    for (const path of ['/', '/admin/users/' + id, '/admin/apps/sample', '/admin/dashboard', '/admin/app-groups']) await get(path);
    assert.match(csrfToken || '', /^[a-f0-9]{64}$/);
    assert.equal((await fetch(base + '/', { headers: { Cookie: cookie, Connection: 'close' } })).status, 200);
    const capped = await fetch(base + '/', { headers: { Cookie: cookie, 'X-Forwarded-For': '198.51.100.1', Connection: 'close' } });
    assert.equal(capped.status, 429); assert.ok(Number(capped.headers.get('Retry-After')) > 0);
    const rejected = await fetch(base + '/admin/users/' + id + '/profile', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded', Connection: 'close' }, body: 'name=Must-not-save', redirect: 'manual' });
    assert.equal(rejected.status, 403); assert.equal((await db.col.users.findOne({ _id: id })).name, user.name);
    const saved = await fetch(base + '/admin/users/' + id + '/profile', { method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken, 'X-Menagerai-Enhance': '1', 'Content-Type': 'application/x-www-form-urlencoded', Connection: 'close' }, body: 'name=Updated&department=Testing', redirect: 'manual' });
    assert.equal(saved.status, 200); assert.equal((await saved.json()).ok, true);
    assert.equal((await db.col.users.findOne({ _id: id })).name, 'Updated');
    const otherSession = await createSession(user);
    const revoked = await fetch(base + '/profile/sessions/' + otherSession + '/revoke', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded', Connection: 'close' }, body: new URLSearchParams({ _csrf: csrfToken }), redirect: 'manual' });
    assert.equal(revoked.status, 302); assert.ok((await db.col.sessions.findOne({ _id: otherSession })).revoked_at);
    const form = new FormData(); form.set('file', new Blob(['email,name\nnew@example.test,New\n'], { type: 'text/csv' }), 'synthetic.csv');
    const queued = await fetch(base + '/admin/users/import', { method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken, 'X-Menagerai-Enhance': '1', 'Idempotency-Key': 'smoke-import', Connection: 'close' }, body: form });
    assert.equal(queued.status, 202);
    const job = await queued.json(); let done;
    for (let i = 0; i < 100; i++) {
      const response = await fetch(base + '/admin/import-jobs/' + job.id, { headers: { Cookie: cookie, Connection: 'close' } });
      assert.equal(response.status, 200); done = await response.json();
      if (done.status === 'succeeded') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(done.status, 'succeeded'); assert.equal(done.processed, 1);
    assert.equal((await db.col.users.findOne({ email: 'new@example.test' })).status, 'active');
    const headers = { Cookie: cookie, 'X-Forwarded-Uri': '/apps/sample/private', 'X-Forwarded-Method': 'GET', Accept: 'application/json', Connection: 'close' };
    assert.equal((await fetch(verify, { headers })).status, 200);
    const jobs = require('../dist/services/import-jobs');
    // Retry an already imported identity: this probes job option serialization,
    // not the legacy sparse-unique constraint on multiple unlinked IdP IDs.
    const optionalRoster = [{ email: 'new@example.test', name: 'New' }];
    const optionalOptions = { role: undefined, autoRule: undefined, source: undefined };
    const firstRetry = await jobs.createImportJob(optionalRoster, optionalOptions, String(id), 'synthetic-optional-retry');
    assert.equal((await jobs.createImportJob(optionalRoster, optionalOptions, String(id), 'synthetic-optional-retry')).id, firstRetry.id);
    for (let n = 0; n < 100; n++) {
      const job = await jobs.getImportJob(firstRetry.id);
      if (job.status === 'succeeded') break;
      assert.ok(['queued', 'running'].includes(job.status));
      if (n === 99) throw new Error('Optional import did not finish');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal((await jobs.createImportJob(optionalRoster, {}, String(id), 'synthetic-optional-retry')).id, firstRetry.id);
    await db.col.roles.updateOne({ key: 'system_admin' }, { $set: { grants: [] } });
    assert.equal((await fetch(verify, { headers })).status, 403);
    assert.equal((await fetch(verify, { headers: { 'X-Forwarded-Uri': '/apps/sample/public', 'X-Forwarded-Method': 'GET', Connection: 'close' } })).status, 200);
    async function preview(path) {
      const response = await fetch(base + path, { headers: { Cookie: cookie, Connection: 'close' }, redirect: 'manual' });
      assert.equal(response.status, 200); assert.equal(response.headers.get('X-Menagerai-Fragment'), 'access-preview');
      assert.equal(response.headers.get('Cache-Control'), 'no-store'); return response.text();
    }
    assert.match(await preview('/admin/users/' + id + '/access-preview'), /sample<\/td><td>—/);
    await db.col.roles.updateOne({ key: 'system_admin' }, { $set: { grants: [{ app: 'sample' }] } });
    assert.ok((await preview('/admin/apps/sample/access-preview')).includes('admin@example.test'));
    await db.col.apps.updateOne({ key: 'sample' }, { $set: { status: 'disabled' } });
    assert.ok(!(await preview('/admin/apps/sample/access-preview')).includes('admin@example.test'));
    assert.equal((await fetch(base + '/admin/apps/sample/access-preview', { headers: { Connection: 'close' }, redirect: 'manual' })).status, 401);
    let queryPlan;
    if (process.env.MONGODB_CONN_STR) {
      await db.col.usageDaily.insertMany(Array.from({ length: 5000 }, (_, i) => ({ user_id: new ObjectId(), app_key: 'synthetic-plan', day: i < 4950 ? '2020-01-01' : '2026-12-09', first_at: now, last_at: now })));
      const explain = await db.col.usageDaily.aggregate([{ $match: { day: { $gte: '2026-12-01' } } }, { $group: { _id: '$app_key', active: { $sum: 1 } } }]).explain('executionStats');
      const indexes = new Set();
      function scan(value) { if (!value || typeof value !== 'object') return; if (value.indexName) indexes.add(value.indexName); Object.values(value).forEach(scan); }
      scan(explain);
      assert.ok(indexes.has('day_1'), 'global date ranking must use the day-leading index');
      queryPlan = { global_date_index: 'day_1', synthetic_history_rows: 5000 };
    }
    console.log(JSON.stringify({ backend: process.env.MONGODB_CONN_STR ? 'mongodb' : 'sqlite-worker', runtime: process.version, synthetic: true, assertions: 'pages, CSRF/native+enhanced saves, idempotent imports, launcher quota, grant revoke, public bypass, fresh previews', timings_ms: timings, query_plan: queryPlan }));
  } finally { await close(web); await close(gateway); await db.close(); }
})().catch((err) => { console.error(err); process.exitCode = 1; });
