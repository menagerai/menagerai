import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import { openSqlite } from '../src/store/sqlite';

it('a separate verifier process sees committed policy edits without TTL or local eviction', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'menagerai-auth-policy-'));
  const dbPath = path.join(dir, 'policy.db');
  const writer = openSqlite(dbPath);
  const id = new ObjectId();
  const now = Date.now();
  await writer.col.users.insertOne({ _id: id, email: 'cross-process@example.test', status: 'active', roles: ['staff'], app_overrides: [] });
  await writer.col.roles.insertOne({ key: 'staff', grants: [{ app: 'demo' }] });
  await writer.col.apps.insertOne({ key: 'demo', status: 'active', proxy_secret: 'before', public_paths: [{ method: 'GET', pattern: '/public' }] });
  await writer.col.sessions.insertOne({ _id: 'sid', user_id: id, created_at: new Date(now), last_seen_at: new Date(now), expires_at: new Date(now + 3600000), absolute_expiry: new Date(now + 7200000) });
  const child = spawn(process.execPath, ['--require', 'tsx/cjs', '--eval', `
    const db = require('./src/db.ts');
    const { buildGatewayApp } = require('./src/app.ts');
    (async () => {
      await db.connect();
      const server = buildGatewayApp().listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
    })().catch(error => { console.error(error); process.exit(1); });
  `], { cwd: process.cwd(), env: { ...process.env, SQLITE_PATH: dbPath, MONGODB_CONN_STR: '', SESSION_COOKIE_NAME: 'menagerai_session', APP_CACHE_TTL_MS: '60000', USER_CACHE_TTL_MS: '60000', DECISION_CACHE_TTL_MS: '60000' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let diagnostics = '';
  child.stderr?.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-4000); });
  child.stdout?.on('data', () => {});
  try {
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`verifier startup timeout: ${diagnostics}`)), 10000);
      child.once('message', (message: any) => { clearTimeout(timer); resolve(message.port); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`verifier exited ${code}: ${diagnostics}`)); });
      child.once('error', error => { clearTimeout(timer); reject(error); });
    });
    // Raw HTTP preserves Sec-Fetch-Mode (Node fetch overwrites it with cors).
    const check = (uri = '/apps/demo/protected', navigate = false) => new Promise<{ status: number; headers: Headers }>((resolve, reject) => {
      const req = httpRequest(`http://127.0.0.1:${port}/gateway/verify`, {
        headers: { 'X-Forwarded-Uri': uri, Cookie: 'menagerai_session=sid', ...(navigate ? { 'Sec-Fetch-Mode': 'navigate' } : {}) },
      }, res => {
        res.resume();
        res.once('end', () => resolve({ status: res.statusCode!, headers: new Headers(res.headers as Record<string, string>) }));
        res.once('error', reject);
      });
      req.once('error', reject); req.end();
    });
    expect((await check()).status).toBe(200);
    await writer.col.roles.updateOne({ key: 'staff' }, { $set: { grants: [] } });
    expect((await check()).status).toBe(403);
    await writer.col.roles.updateOne({ key: 'staff' }, { $set: { grants: [{ app: 'demo' }] } });
    await writer.col.apps.updateOne({ key: 'demo' }, { $set: { proxy_secret: 'after' } });
    const rotated = await check();
    expect(rotated.status).toBe(200);
    expect(rotated.headers.get('x-menagerai-proxy-secret')).toBe('after');
    await writer.col.users.updateOne({ _id: id }, { $set: { status: 'disabled' } });
    expect((await check()).status).toBe(401);
    await writer.col.users.updateOne({ _id: id }, { $set: { status: 'active' } });
    await writer.col.sessions.updateOne({ _id: 'sid' }, { $set: { revoked_at: new Date() } });
    const revoked = await check('/apps/demo/protected', true);
    expect(revoked.status).toBe(302);
    expect(revoked.headers.get('location')).toContain('&force=1');
    expect((await check('/apps/demo/public')).status).toBe(200);
    await writer.col.apps.updateOne({ key: 'demo' }, { $set: { status: 'disabled' } });
    expect((await check('/apps/demo/public')).status).toBe(404);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited;
    }
    await writer.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);
