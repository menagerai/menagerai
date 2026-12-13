import path from 'path';
import cookieParser from 'cookie-parser';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  cfg: { demoMode: true, brandName: 'Menagerai', trustedProxies: ['loopback', 'linklocal', 'uniquelocal'], rateLimit: { windowMs: 60000, accessMax: 600, launcherMax: 120, demoLoginMax: 120, adminMax: 300, signInMax: 120, apiMax: 600, apiAuthFailureMax: 60 } },
  usersFindOne: vi.fn(),
  usersUpdateOne: vi.fn(),
  createSession: vi.fn(async () => 'sid1'),
  setSessionCookie: vi.fn(),
  clearSessionCookie: vi.fn(),
  destroySession: vi.fn(),
  getSessionId: vi.fn(() => undefined),
  audit: vi.fn(),
  seedDemo: vi.fn(async () => {}),
  armReset: vi.fn(),
  getResetAt: vi.fn(() => null),
}));

vi.mock('../src/config', () => ({ config: h.cfg }));
vi.mock('../src/db', () => ({ col: { users: { findOne: h.usersFindOne, updateOne: h.usersUpdateOne } } }));
vi.mock('../src/audit', () => ({ audit: h.audit }));
vi.mock('../src/sessions', () => ({
  createSession: h.createSession,
  setSessionCookie: h.setSessionCookie,
  clearSessionCookie: h.clearSessionCookie,
  destroySession: h.destroySession,
  getSessionId: h.getSessionId,
}));
vi.mock('../src/demo/seed', () => ({
  seedDemo: h.seedDemo,
  DEMO_PERSONAS: [
    { key: 'ada', email: 'ada@demo.menagerai.dev', shortName: 'Ada', name: 'Ada', roles: ['system_admin'], overrides: [] },
    { key: 'bo', email: 'bo@demo.menagerai.dev', shortName: 'Bo', name: 'Bo', roles: ['analyst'], overrides: [] },
  ],
}));
vi.mock('../src/demo/reset', () => ({ armReset: h.armReset, getResetAt: h.getResetAt }));

import { demoAuthRouter } from '../src/demo/auth';
import * as admission from '../src/middleware/rate-limit';
import { i18n } from '../src/i18n'; // real — supplies res.locals.t for the picker view

function makeApp(sessionId?: string) {
  const app = express();
  app.set('trust proxy', h.cfg.trustedProxies);
  app.set('view engine', 'ejs');
  app.set('views', path.resolve(__dirname, '..', 'views'));
  app.use(cookieParser());
  app.use(express.urlencoded({ extended: true }));
  app.use(i18n);
  app.use((_req, res, next) => {
    res.locals.brand = 'Menagerai';
    const t = res.locals.t as (k: string, v?: Record<string, string | number>) => string;
    res.locals.t = (k: string, v?: Record<string, string | number>) => t(k, { brand: 'Menagerai', ...(v || {}) });
    next();
  });
  app.use((req, _res, next) => { (req as { sessionId?: string }).sessionId = sessionId; next(); }); // trusted session fixture
  app.use(demoAuthRouter);
  return app;
}

beforeEach(() => {
  h.cfg.demoMode = true;
  h.usersFindOne.mockReset();
  h.createSession.mockClear();
  h.setSessionCookie.mockClear();
  h.armReset.mockClear();
  h.seedDemo.mockClear();
});
afterEach(() => { vi.clearAllMocks(); (admission as any).demoLoginRateLimit?.resetKey('127.0.0.1'); });

describe('GET /login (persona picker)', () => {
  it('renders and lists the persona emails', async () => {
    const res = await request(makeApp()).get('/login');
    expect(res.status).toBe(200);
    expect(res.text).toContain('ada@demo.menagerai.dev');
    expect(res.text).toContain('bo@demo.menagerai.dev');
    expect(res.text).toContain('/demo/personas/ada.png');
    expect(res.text).toContain('>Sign in as Ada</button>');
    expect(res.text).not.toContain('>Sign in as Ada (Superadmin)</button>');
  });
});

describe('POST /demo/login', () => {
  it('caps anonymous persona login per real client before database access', async () => {
    h.usersFindOne.mockResolvedValue({ _id: 'u1', email: 'bo@demo.menagerai.dev', status: 'active' });
    const app = makeApp();
    const login = (xff: string) => request(app).post('/demo/login').set('X-Forwarded-For', xff).type('form').send({ email: 'bo@demo.menagerai.dev' });
    for (let n = 0; n < 120; n++) expect((await login('192.0.2.1')).status).toBe(302);
    const reads = h.usersFindOne.mock.calls.length;
    const rejected = await login('198.51.100.2, 192.0.2.1'); // a client-written prefix doesn't reset the budget
    expect(rejected.status).toBe(429); expect(Number(rejected.headers['retry-after'])).toBeGreaterThan(0);
    expect(h.usersFindOne).toHaveBeenCalledTimes(reads);
    expect((await login('198.51.100.2')).status).toBe(302); // another client has its own budget
  });
  it('requires the rendered CSRF proof before replacing an existing cookie identity', async () => {
    h.usersFindOne.mockResolvedValue({ _id: 'u1', email: 'bo@demo.menagerai.dev', status: 'active' });
    const app = makeApp('existing-demo-session');
    const denied = await request(app).post('/demo/login').type('form').send({ email: 'bo@demo.menagerai.dev' });
    expect(denied.status).toBe(403); expect(h.usersFindOne).not.toHaveBeenCalled(); expect(h.createSession).not.toHaveBeenCalled();
    const page = await request(app).get('/login');
    const token = /name="csrf-token" content="([a-f0-9]{64})"/.exec(page.text)?.[1];
    expect(token).toBeTruthy(); expect(page.text).toContain('name="_csrf"');
    const saved = await request(app).post('/demo/login').type('form').send({ email: 'bo@demo.menagerai.dev', _csrf: token });
    expect(saved.status).toBe(302); expect(h.createSession).toHaveBeenCalledTimes(1);
  });
  it('answers a malformed next that normalizes to an unparseable URL with a redirect home, not a crash', async () => {
    h.usersFindOne.mockResolvedValueOnce({ _id: 'u1', email: 'bo@demo.menagerai.dev', status: 'active' });
    const res = await request(makeApp()).post('/demo/login').type('form').send({ email: 'bo@demo.menagerai.dev', next: '/a/..//[' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/');
  });
  it('mints a session for a known persona, arms the reset, and redirects to a safe next', async () => {
    h.usersFindOne.mockResolvedValueOnce({ _id: 'u1', email: 'bo@demo.menagerai.dev', status: 'active' });
    const res = await request(makeApp()).post('/demo/login').type('form').send({ email: 'bo@demo.menagerai.dev', next: '/apps/pulse' });
    expect(h.createSession).toHaveBeenCalledTimes(1);
    expect(h.setSessionCookie).toHaveBeenCalledTimes(1);
    expect(h.armReset).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/apps/pulse');
  });

  it('sanitizes an open-redirect next to /', async () => {
    h.usersFindOne.mockResolvedValueOnce({ _id: 'u1', email: 'bo@demo.menagerai.dev', status: 'active' });
    const res = await request(makeApp()).post('/demo/login').type('form').send({ email: 'bo@demo.menagerai.dev', next: '//evil.com' });
    expect(res.headers.location).toBe('/');
  });

  it('rejects an email that is not a defined persona (no session)', async () => {
    const res = await request(makeApp()).post('/demo/login').type('form').send({ email: 'intruder@demo.menagerai.dev' });
    expect(h.createSession).not.toHaveBeenCalled();
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/login');
  });

  it('404s when demo mode is off (defense in depth)', async () => {
    h.cfg.demoMode = false;
    const res = await request(makeApp()).post('/demo/login').type('form').send({ email: 'bo@demo.menagerai.dev' });
    expect(res.status).toBe(404);
    expect(h.createSession).not.toHaveBeenCalled();
  });
});

describe('GET /demo/status', () => {
  it('returns the demo flag and reset epoch', async () => {
    const res = await request(makeApp()).get('/demo/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ demoMode: true, resetAt: null });
  });
});
