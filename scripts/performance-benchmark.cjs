/* Synthetic before/after server benchmark. Never point this at production. */
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
process.env.SQLITE_PATH = ':memory:';
process.env.MONGODB_CONN_STR ||= '';
process.env.DEMO_MODE = 'false';
process.env.COOKIE_SECURE = 'false';
process.env.COOKIE_NAME = 'menagerai_session';
process.env.PORTAL_BASE_URL = 'http://localhost:3000';
for (const key of ['LOGTO_ISSUER', 'LOGTO_APP_ID', 'LOGTO_APP_SECRET', 'LOGTO_M2M_APP_ID', 'LOGTO_M2M_APP_SECRET', 'LOGTO_MGMT_RESOURCE', 'LLM_PROXY_URL', 'LLM_PROXY_KEY']) process.env[key] = '';
if (!/^mongodb:\/\/(?:127\.0\.0\.1|localhost|menagerai-perf-mongo)(?::\d+)?\/?$/.test(process.env.MONGODB_CONN_STR)) throw new Error('Benchmark requires isolated local MongoDB');
const database = 'menagerai_performance_test_' + randomUUID().replace(/-/g, '');
process.env.MONGODB_DB = database;
const { ObjectId, MongoClient } = require('mongodb');
const db = require('../dist/db');
const { buildPublicApp, buildGatewayApp } = require('../dist/app');
const { createSession } = require('../dist/sessions');
async function listen(app) { return new Promise((resolve) => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); }); }
async function close(server) { if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } }
(async () => {
  let web, gateway; const counts = {};
  try {
    await db.connect();
    const now = new Date(), users = Array.from({ length: 103 }, (_, i) => ({ _id: new ObjectId(), email: 'u' + i + '@example.test', name: 'Synthetic ' + i, status: 'active', source: 'manual', roles: [i ? 'employee' : 'system_admin'], app_overrides: [], created_at: now, updated_at: now }));
    const apps = Array.from({ length: 30 }, (_, i) => ({ key: 'sample' + i, name: 'Synthetic app ' + i, status: 'active', auth_mode: 'proxy', proxy_secret: 'synthetic-only', public_paths: [], created_at: now, updated_at: now }));
    await db.col.users.insertMany(users); await db.col.apps.insertMany(apps);
    for (const key of ['employee', 'system_admin']) await db.col.roles.insertOne({ key, name: key, grants: apps.map((app) => ({ app: app.key })), created_at: now, updated_at: now });
    await db.col.usageDaily.insertMany(Array.from({ length: 5000 }, (_, i) => ({ user_id: users[i % 103]._id, app_key: apps[Math.floor(i / 103) % 30].key, day: i < 3090 ? '2026-12-08' : '2026-12-09', first_at: now, last_at: now })));
    const cookie = 'menagerai_session=' + await createSession(users[0]);
    web = await listen(buildPublicApp({ mountGateway: false, startup: { ok: true, problems: [], checkedAt: now } })); gateway = await listen(buildGatewayApp());
    for (const [name, collection] of Object.entries(db.col)) {
      for (const method of ['findOne', 'updateOne', 'updateMany', 'deleteOne', 'insertOne']) {
        const original = collection[method].bind(collection);
        collection[method] = (...args) => { counts[name + '.' + method] = (counts[name + '.' + method] || 0) + 1; return original(...args); };
      }
      for (const method of ['find', 'aggregate']) {
        const original = collection[method].bind(collection);
        collection[method] = (...args) => { const cursor = original(...args), read = cursor.toArray.bind(cursor); cursor.toArray = (...opts) => { counts[name + '.' + method] = (counts[name + '.' + method] || 0) + 1; return read(...opts); }; return cursor; };
      }
    }
    const base = 'http://127.0.0.1:' + web.address().port;
    const targets = [
      ['gateway', 'http://127.0.0.1:' + gateway.address().port + '/gateway/verify', { 'X-Forwarded-Uri': '/apps/sample0/private', 'X-Forwarded-Method': 'GET', Accept: 'application/json' }, 20],
      ['user_detail', base + '/admin/users/' + users[0]._id, {}, 6],
      ['app_detail', base + '/admin/apps/sample0', {}, 6],
      ['dashboard', base + '/admin/dashboard', {}, 6],
    ];
    const results = {};
    async function request(url, headers) { const response = await fetch(url, { headers: { Cookie: cookie, Connection: 'close', ...headers }, redirect: 'manual' }); assert.equal(response.status, 200); await response.arrayBuffer(); }
    for (const [label, url, headers, n] of targets) {
      await request(url, headers); await new Promise((r) => setTimeout(r, 20));
      for (const key of Object.keys(counts)) delete counts[key];
      const samples = [];
      for (let i = 0; i < n; i++) { const start = performance.now(); await request(url, headers); samples.push(performance.now() - start); }
      samples.sort((a, b) => a - b);
      results[label] = { samples: n, median_ms: Math.round(samples[Math.floor(n / 2)] * 100) / 100, p95_ms: Math.round(samples[Math.ceil(n * .95) - 1] * 100) / 100, operations_per_request: Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, value / n])) };
    }
    console.log(JSON.stringify({ label: process.env.BENCH_LABEL || 'unlabeled', synthetic: true, runtime: process.version, users: users.length, apps: apps.length, usage_rows: 5000, results }));
  } finally {
    await close(web); await close(gateway); await db.close();
    const cleanup = new MongoClient(process.env.MONGODB_CONN_STR);
    try { await cleanup.connect(); await cleanup.db(database).dropDatabase(); } finally { await cleanup.close(); }
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
