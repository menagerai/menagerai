import { EventEmitter } from 'node:events';
import cookieParser from 'cookie-parser';
import express from 'express';
import path from 'path';
import { ObjectId } from 'mongodb';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  createImportJob: vi.fn(), getImportJob: vi.fn(), resumeImportJob: vi.fn(),
  findOne: vi.fn(),
  updateOne: vi.fn(),
  userDeleteOne: vi.fn(),
  userUpdateMany: vi.fn(),
  destroyUserSessions: vi.fn(),
  evictUser: vi.fn(),
  evictAll: vi.fn(),
  mgmtSetSuspended: vi.fn(),
  mgmtDeleteUser: vi.fn(),
  mgmtUpdateUser: vi.fn(),
  managementConfigured: vi.fn(),
  ruleFindOne: vi.fn(),
  ruleDeleteOne: vi.fn(),
  ruleUpdateOne: vi.fn(),
  roleFindOne: vi.fn(),
  roleDeleteOne: vi.fn(),
  roleUpdateOne: vi.fn(),
  appFindOne: vi.fn(),
  appDeleteOne: vi.fn(),
  appUpdateOne: vi.fn(),
  roleUpdateMany: vi.fn(),
  usageDeleteMany: vi.fn(),
  usageUpdateMany: vi.fn(),
  userInsertOne: vi.fn(),
  ruleInsertOne: vi.fn(),
  ruleFind: vi.fn(),
  userFind: vi.fn(),
  roleFind: vi.fn(),
  appFind: vi.fn(),
}));

const SUPERADMIN = 'admin@example.com';

vi.mock('../src/db', () => ({
  col: {
    users: { findOne: h.findOne, find: h.userFind, insertOne: h.userInsertOne, updateOne: h.updateOne, deleteOne: h.userDeleteOne, updateMany: h.userUpdateMany },
    emailRules: { findOne: h.ruleFindOne, find: h.ruleFind, insertOne: h.ruleInsertOne, deleteOne: h.ruleDeleteOne, updateOne: h.ruleUpdateOne },
    roles: { findOne: h.roleFindOne, find: h.roleFind, deleteOne: h.roleDeleteOne, updateOne: h.roleUpdateOne, updateMany: h.roleUpdateMany },
    apps: { findOne: h.appFindOne, find: h.appFind, deleteOne: h.appDeleteOne, updateOne: h.appUpdateOne },
    usageDaily: { deleteMany: h.usageDeleteMany, updateMany: h.usageUpdateMany },
    // App pages list the (display-only) app groups for the group picker.
    appGroups: { find: () => ({ sort: () => ({ toArray: async () => [] }) }), findOne: async () => null },
  },
}));
vi.mock('../src/usage', () => ({
  dashboardActivitySnapshot: vi.fn(async () => ({ appCounts: new Map(), userCounts: new Map() })),
  topAppsForUser: vi.fn(async () => []),
  topUsersForApp: vi.fn(async () => []),
  topAppsByActivity: vi.fn(async () => []),
  topUsersByActivity: vi.fn(async () => []),
  DASHBOARD_RANK_DAYS: 30,
  dailyCountsForUser: vi.fn(async () => new Map()),
  dailyCountsForApp: vi.fn(async () => new Map()),
  heatmapSinceDay: () => '2025-01-01',
  buildHeatmap: () => ({ weeks: [], max: 0 }),
  usageDay: () => '2026-06-25',
}));
vi.mock('../src/sessions', () => ({ destroyUserSessions: h.destroyUserSessions, getSessionId: () => undefined, touchSession: async () => null, sessionIsRevoked: async () => false }));
vi.mock('../src/decide', async (orig) => ({ ...(await orig<Record<string, unknown>>()), decide: vi.fn(async () => ({ allowed: false })), evictUser: h.evictUser, evictAll: h.evictAll }));
// Provisioning now flows through the IdP seam: getIdentityProvider().provisioning
// is present exactly when management is configured (toggled via h.managementConfigured).
vi.mock('../src/idp', () => ({
  getIdentityProvider: () => ({
    name: 'Logto',
    oidcClient: vi.fn(),
    userinfo: vi.fn(),
    provisioning: h.managementConfigured()
      ? { createUser: vi.fn(async () => ({ id: 'logto-new' })), updateUser: h.mgmtUpdateUser, deleteUser: h.mgmtDeleteUser, setSuspended: h.mgmtSetSuspended }
      : undefined,
  }),
}));
vi.mock('../src/idp/config', () => ({ managementConfigured: h.managementConfigured }));
vi.mock('../src/config', () => ({ config: { superadminEmail: 'admin@example.com', llmTimeoutMs: 60000, usageHeatmapDays: 365, dashboardTopLimit: 6, usageTopLimit: 10, defaultBaseUrls: [], rateLimit: { windowMs: 60000, accessMax: 600, launcherMax: 120, demoLoginMax: 120, adminMax: 300, signInMax: 120, apiMax: 600, apiAuthFailureMax: 60 } } }));
// Keep the REAL matchEmail (the import route uses it); override only emailAllowed.
vi.mock('../src/rules', async (orig) => ({ ...(await orig<Record<string, unknown>>()), emailAllowed: vi.fn(async () => true) }));
vi.mock('../src/services/import-jobs', () => ({ createImportJob: h.createImportJob, getImportJob: h.getImportJob, resumeImportJob: h.resumeImportJob }));
vi.mock('../src/audit', () => ({ audit: vi.fn() }));
// LLM seam: off by default (matches the bare config mock); dashboard tests flip
// llmConfigured and check which fetchers each route calls.
const llm = vi.hoisted(() => ({
  llmConfigured: vi.fn(() => false),
  llmUserConfigured: vi.fn(() => false),
  fetchAllAppLlmTotals: vi.fn(async () => new Map()),
  fetchAllUserLlmTotals: vi.fn(async () => new Map()),
  fetchAppLlmDaily: vi.fn(async () => null),
  fetchUserLlmDaily: vi.fn(async () => null),
}));
vi.mock('../src/llm', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...llm }));

import { adminRouter, sendLlmFragment } from '../src/routes/admin';
import { i18n } from '../src/i18n'; // real (not mocked) — needed so views render with t()
import { topAppsByActivity, topUsersByActivity, dailyCountsForApp, dailyCountsForUser, dashboardActivitySnapshot } from '../src/usage'; // mocked above

function appAs(user: unknown) {
  const app = express();
  app.use(cookieParser());
  app.use(express.urlencoded({ extended: true }));
  app.use((req, _res, next) => {
    (req as { user?: unknown }).user = user;
    next();
  });
  app.use('/admin', adminRouter);
  return app;
}

// Real EJS engine + i18n so views (and their partials) actually render; fmtTime
// stands in for the helper src/app.ts exposes to every template.
function renderApp(user: unknown) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.resolve('views'));
  app.use(cookieParser());
  app.use(i18n);
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => {
    (req as { user?: unknown }).user = user;
    res.locals.fmtTime = (v: unknown) => (v ? String(v) : '');
    next();
  });
  app.use('/admin', adminRouter);
  return app;
}

const admin = { _id: 'admin1', email: 'admin@example.com', roles: ['system_admin'] };
const targetId = new ObjectId();

beforeEach(() => {
  Object.values(h).forEach((fn) => fn.mockReset());
  h.updateOne.mockResolvedValue({});
  h.findOne.mockResolvedValue({ _id: targetId, email: 't@example.com', status: 'active', logto_user_id: null });
  h.ruleDeleteOne.mockResolvedValue({ deletedCount: 1 });
  h.ruleUpdateOne.mockResolvedValue({ modifiedCount: 1 });
  h.userDeleteOne.mockResolvedValue({ deletedCount: 1 });
  h.userUpdateMany.mockResolvedValue({ modifiedCount: 0 });
  h.roleUpdateMany.mockResolvedValue({ modifiedCount: 0 });
  h.roleDeleteOne.mockResolvedValue({ deletedCount: 1 });
  h.roleUpdateOne.mockResolvedValue({});
  h.appDeleteOne.mockResolvedValue({ deletedCount: 1 });
  h.appUpdateOne.mockResolvedValue({});
  h.usageDeleteMany.mockResolvedValue({ deletedCount: 0 });
  h.usageUpdateMany.mockResolvedValue({ modifiedCount: 0 });
  h.managementConfigured.mockReturnValue(false); // default: no Logto M2M
  h.mgmtUpdateUser.mockResolvedValue(undefined);
  h.userInsertOne.mockResolvedValue({ insertedId: new ObjectId() });
  h.ruleInsertOne.mockResolvedValue({});
  h.ruleFind.mockReturnValue({ toArray: async () => [] }); // no active rules by default
  h.userFind.mockReturnValue({ toArray: async () => [], project: () => ({ toArray: async () => [] }) });
  h.roleFind.mockReturnValue({ toArray: async () => [], sort: () => ({ toArray: async () => [] }) });
  h.appFind.mockReturnValue({ sort: () => ({ toArray: async () => [] }) });
});

describe('access-preview fragments after policy saves', () => {
  it('renders changed user access after removing roles, with no activity/LLM scans', async () => {
    let target = { _id: targetId, email: 't@example.com', status: 'active', roles: ['staff'] };
    h.findOne.mockImplementation(async () => target);
    h.updateOne.mockImplementation(async (_filter, update) => { target = { ...target, ...update.$set }; return {}; });
    h.roleFind.mockReturnValue({ sort: () => ({ toArray: async () => [{ key: 'staff', grants: [{ app: '<crm>' }] }] }) });
    h.appFind.mockReturnValue({ sort: () => ({ toArray: async () => [{ key: '<crm>', status: 'active' }] }) });
    const app = renderApp(admin), url = `/admin/users/${targetId}/access-preview`;
    const before = await request(app).get(url);
    expect(before.status).toBe(200); expect(before.text).toContain('✓');
    expect(before.text).toContain('&lt;crm&gt;'); expect(before.text).not.toContain('<html');
    const saved = await request(app).post(`/admin/users/${targetId}/roles`).set('X-Menagerai-Enhance', '1').send('');
    expect(saved.body.accessPreview).toEqual({ url, target: 'userAccessPreview' });
    vi.mocked(dailyCountsForUser).mockClear(); llm.fetchUserLlmDaily.mockClear(); h.appFind.mockClear(); h.roleFind.mockClear();
    const after = await request(app).get(url);
    expect(after.status).toBe(200); expect(after.text).not.toContain('✓'); expect(after.text).toContain('—');
    expect(after.headers['x-menagerai-fragment']).toBe('access-preview'); expect(after.headers['cache-control']).toBe('no-store');
    expect(h.appFind).toHaveBeenCalledTimes(1); expect(h.roleFind).toHaveBeenCalledTimes(1);
    expect(dailyCountsForUser).not.toHaveBeenCalled(); expect(llm.fetchUserLlmDaily).not.toHaveBeenCalled();
  });
  it('removes users from a disabled app preview and preserves native POST redirects', async () => {
    let appDoc = { key: 'crm', name: 'CRM', status: 'active', public_paths: [], default_base_url: null };
    h.appFindOne.mockImplementation(async () => appDoc);
    h.appUpdateOne.mockImplementation(async (_filter, update) => { appDoc = { ...appDoc, ...update.$set }; return {}; });
    h.userFind.mockReturnValue({ toArray: async () => [{ status: 'active', email: '<staff>@example.com', roles: ['staff'] }] });
    h.roleFind.mockReturnValue({ toArray: async () => [{ key: 'staff', grants: [{ app: 'crm' }] }] });
    const app = renderApp(admin), url = '/admin/apps/crm/access-preview';
    const before = await request(app).get(url);
    expect(before.status).toBe(200); expect(before.text).toContain('&lt;staff&gt;@example.com');
    const saved = await request(app).post('/admin/apps/crm').set('X-Menagerai-Enhance', '1').send('name=CRM&status=disabled&public_paths=[]');
    expect(saved.body.ok).toBe(true); expect(saved.body.accessPreview).toEqual({ url, target: 'appAccessPreview' });
    vi.mocked(dailyCountsForApp).mockClear(); llm.fetchAppLlmDaily.mockClear(); h.userFind.mockClear(); h.roleFind.mockClear();
    const after = await request(app).get(url);
    expect(after.status).toBe(200); expect(after.text).not.toContain('staff&gt;'); expect(after.text).toContain('data-access-preview="app"');
    expect(h.userFind).toHaveBeenCalledTimes(1); expect(h.roleFind).toHaveBeenCalledTimes(1);
    expect(dailyCountsForApp).not.toHaveBeenCalled(); expect(llm.fetchAppLlmDaily).not.toHaveBeenCalled();
    expect((await request(app).post('/admin/apps/crm').send('name=CRM&status=disabled&public_paths=[]')).status).toBe(302);
  });
  it('reauthorizes fragments and returns honest 404s', async () => {
    expect((await request(renderApp({ roles: [] })).get(`/admin/users/${targetId}/access-preview`)).status).toBe(403);
    expect((await request(renderApp({ roles: [] })).get('/admin/apps/crm/access-preview')).status).toBe(403);
    expect((await request(renderApp(admin)).get('/admin/users/not-an-id/access-preview')).status).toBe(404);
    h.findOne.mockResolvedValue(null); h.appFindOne.mockResolvedValue(null);
    expect((await request(renderApp(admin)).get(`/admin/users/${targetId}/access-preview`)).status).toBe(404);
    expect((await request(renderApp(admin)).get('/admin/apps/missing/access-preview')).status).toBe(404);
  });
});

describe('ordering reconciliation read', () => {
  it('returns ordered keys without activity work and reauthorizes the request', async () => {
    const res = await request(appAs(admin)).get('/admin/app-groups/order');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ keys: [] });
    expect((await request(appAs({ roles: [] })).get('/admin/app-groups/order')).status).toBe(403);
  });
});

describe('admin authorization boundary (via router)', () => {
  it('blocks a non-admin from the admin area', async () => {
    const res = await request(appAs({ email: 'x@example.com', roles: ['staff'] }))
      .get('/admin/users')
      .set('Accept', 'text/html');
    expect(res.status).toBe(403);
  });

  it('redirects /admin to the dashboard (the first sidebar section)', async () => {
    const res = await request(appAs(admin)).get('/admin');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/admin/dashboard');
  });
});

describe('GET /admin/dashboard — render', () => {
  beforeEach(() => {
    Object.values(llm).forEach((fn) => fn.mockClear());
    llm.llmConfigured.mockReturnValue(false);
  });

  it('uses one activity snapshot for ranking and every card instead of N daily queries', async () => {
    vi.mocked(dailyCountsForApp).mockClear();
    vi.mocked(dailyCountsForUser).mockClear();
    vi.mocked(dashboardActivitySnapshot).mockClear();
    vi.mocked(topAppsByActivity).mockResolvedValueOnce([{ app_key: 'demo', name: 'Demo', active: 12 }]);
    const res = await request(renderApp(admin)).get('/admin/dashboard');
    expect(res.status).toBe(200);
    expect(dashboardActivitySnapshot).toHaveBeenCalledTimes(1);
    expect(dailyCountsForApp).not.toHaveBeenCalled();
    expect(dailyCountsForUser).not.toHaveBeenCalled();
  });

  it('renders activity-only with no loader when LLM is off', async () => {
    const res = await request(renderApp(admin)).get('/admin/dashboard').set('Accept', 'text/html');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('data-llm-src="');
    expect(res.text).not.toContain('class="muted llm-status"');
  });

  it('renders activity-only immediately and loads LLM data in the background when configured', async () => {
    llm.llmConfigured.mockReturnValue(true);
    vi.mocked(topAppsByActivity).mockResolvedValueOnce([{ app_key: 'demo', name: 'Demo', active: 12 }]);
    const res = await request(renderApp(admin)).get('/admin/dashboard').set('Accept', 'text/html');
    expect(res.status).toBe(200);
    expect(res.text).toContain('data-llm-src="/admin/dashboard/llm"'); // background loader
    expect(res.text).toContain('Loading LLM usage from LiteLLM');
    // The page itself never touches the proxy, and ranks on activity alone.
    expect(llm.fetchAllAppLlmTotals).not.toHaveBeenCalled();
    expect(llm.fetchAppLlmDaily).not.toHaveBeenCalled();
    expect(vi.mocked(topAppsByActivity).mock.calls.at(-1)![2]).toBeUndefined();
  });

  it('serves the LLM-boosted body fragment at /dashboard/llm', async () => {
    llm.llmConfigured.mockReturnValue(true);
    const totals = new Map([['demo', { spend: 4, tokens: 1e6 }]]);
    llm.fetchAllAppLlmTotals.mockResolvedValueOnce(totals);
    llm.fetchAppLlmDaily.mockResolvedValueOnce([{ day: '2025-06-01', spend: 4, totalTokens: 1e6 }] as never);
    vi.mocked(topAppsByActivity).mockResolvedValueOnce([{ app_key: 'demo', name: 'Demo', active: 12 }]);
    const res = await request(renderApp(admin)).get('/admin/dashboard/llm').set('Accept', 'text/html');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('<html'); // fragment only, no page shell
    expect(res.text).toContain('class="dash-body"');
    expect(res.text).toContain('$4.00'); // LLM score row
    expect(res.text).not.toContain('class="muted llm-status"'); // no loader inside the fragment
    // Ranked with the LLM boost.
    expect(vi.mocked(topAppsByActivity).mock.calls.at(-1)![2]).toMatchObject({ totals });
  });

  it('shows the warning in the fragment when the proxy pull fails', async () => {
    llm.llmConfigured.mockReturnValue(true);
    llm.fetchAllAppLlmTotals.mockRejectedValueOnce(new Error('timeout'));
    const res = await request(renderApp(admin)).get('/admin/dashboard/llm').set('Accept', 'text/html');
    expect(res.status).toBe(200);
    expect(res.text).toContain('temporarily unavailable');
    expect(llm.fetchAppLlmDaily).not.toHaveBeenCalled(); // down section skips its overlay
  });

  it('renders Top apps / Top users cards, each linking to its entity', async () => {
    vi.mocked(topAppsByActivity).mockResolvedValueOnce([{ app_key: 'demo', name: 'Demo', active: 12 }]);
    vi.mocked(topUsersByActivity).mockResolvedValueOnce([{ user_id: 'u1', email: 'dau@example.com', name: 'Dau User', active: 9 }]);
    const res = await request(renderApp(admin)).get('/admin/dashboard').set('Accept', 'text/html');
    expect(res.status).toBe(200);
    expect(res.text).toContain('/admin/apps/demo'); // app card links through
    expect(res.text).toContain('dau@example.com');
    expect(res.text).toContain('/admin/users/u1'); // user card links through
    expect(res.text).toContain('Dau User'); // name shown beside the email
    expect(res.text).toContain('>Activity<'); // activity row in the score table
    expect(res.text).toContain('score-table'); // metrics rendered as a small table
    expect(res.text).toContain('>30d</th>'); // rank-window column header
  });
});

// Detail pages carry the same LLM overlay as the dashboard cards, so they must not
// block on a slow (cold) LiteLLM pull either: the page renders activity-only and
// fetches its activity block, LLM-enriched, from a background fragment route.
describe('detail pages — lazy LLM overlay', () => {
  const appDoc = { key: 'demo', name: 'Demo', base_path: '/apps/demo', auth_mode: 'proxy', status: 'active', description: '', proxy_secret: 's', public_paths: [] };
  const userDoc = { _id: targetId, email: 't@example.com', status: 'active', roles: [], app_overrides: [], department: '', logto_user_id: null, last_login_at: null };
  const LLM_ROWS = [{ day: '2025-06-01', spend: 4, totalTokens: 1e6 }];
  const never = () => new Promise<never>(() => {}); // a proxy pull that never answers

  beforeEach(() => {
    Object.values(llm).forEach((fn) => fn.mockReset());
    llm.llmConfigured.mockReturnValue(true);
    llm.llmUserConfigured.mockReturnValue(true);
    h.appFindOne.mockResolvedValue(appDoc);
    h.findOne.mockResolvedValue(userDoc);
  });

  it('app page renders at once with a background loader, without waiting on the proxy', async () => {
    llm.fetchAppLlmDaily.mockImplementation(never);
    const res = await request(renderApp(admin)).get('/admin/apps/demo').set('Accept', 'text/html').timeout(2_000);
    expect(res.status).toBe(200);
    expect(res.text).toContain('data-llm-src="/admin/apps/demo/llm"');
    expect(res.text).toContain('Loading LLM usage from LiteLLM');
    expect(llm.fetchAppLlmDaily).not.toHaveBeenCalled();
  });

  it('user page renders at once with a background loader, without waiting on the proxy', async () => {
    llm.fetchUserLlmDaily.mockImplementation(never);
    const res = await request(renderApp(admin)).get(`/admin/users/${targetId}`).set('Accept', 'text/html').timeout(2_000);
    expect(res.status).toBe(200);
    expect(res.text).toContain(`data-llm-src="/admin/users/${targetId}/llm"`);
    expect(llm.fetchUserLlmDaily).not.toHaveBeenCalled();
  });

  it('serves the LLM-enriched app activity fragment', async () => {
    llm.fetchAppLlmDaily.mockResolvedValueOnce(LLM_ROWS as never);
    const res = await request(renderApp(admin)).get('/admin/apps/demo/llm').set('Accept', 'text/html');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('<html');
    expect(res.text).toContain('$4.00'); // LLM score row
    expect(res.text).toContain('1.0M');
    expect(res.text).not.toContain('data-llm-src'); // the swapped-in block is final
    expect(llm.fetchAppLlmDaily).toHaveBeenCalledWith('demo', expect.any(String));
  });

  it('serves the LLM-enriched user activity fragment', async () => {
    llm.fetchUserLlmDaily.mockResolvedValueOnce(LLM_ROWS as never);
    const res = await request(renderApp(admin)).get(`/admin/users/${targetId}/llm`).set('Accept', 'text/html');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('<html');
    expect(res.text).toContain('$4.00');
    expect(llm.fetchUserLlmDaily).toHaveBeenCalledWith('t@example.com', expect.any(String));
  });

  it('fragment shows the warning when the proxy pull fails', async () => {
    llm.fetchAppLlmDaily.mockRejectedValueOnce(new Error('timeout'));
    const res = await request(renderApp(admin)).get('/admin/apps/demo/llm').set('Accept', 'text/html');
    expect(res.status).toBe(200);
    expect(res.text).toContain('temporarily unavailable');
  });

  it('fragments render in the page locale (cookie / Accept-Language carry over to fetch)', async () => {
    llm.fetchAppLlmDaily.mockRejectedValueOnce(new Error('timeout'));
    const viaCookie = await request(renderApp(admin)).get('/admin/apps/demo/llm').set('Cookie', 'menagerai_lang=zh');
    expect(viaCookie.text).toContain('来自 LiteLLM 的 LLM 使用数据暂时不可用');
    const page = await request(renderApp(admin)).get('/admin/apps/demo').set('Accept-Language', 'zh-CN,zh;q=0.9');
    expect(page.text).toContain('正在从 LiteLLM 加载 LLM 使用数据'); // loading line
  });

  it('fragment 404s for an unknown app or user', async () => {
    h.appFindOne.mockResolvedValue(null);
    h.findOne.mockResolvedValue(null);
    expect((await request(renderApp(admin)).get('/admin/apps/nope/llm')).status).toBe(404);
    expect((await request(renderApp(admin)).get(`/admin/users/${targetId}/llm`)).status).toBe(404);
  });

  it('renders no loader when LLM is off', async () => {
    llm.llmConfigured.mockReturnValue(false);
    llm.llmUserConfigured.mockReturnValue(false);
    const a = await request(renderApp(admin)).get('/admin/apps/demo').set('Accept', 'text/html');
    const u = await request(renderApp(admin)).get(`/admin/users/${targetId}`).set('Accept', 'text/html');
    expect(a.text).not.toContain('data-llm-src="');
    expect(u.text).not.toContain('data-llm-src="');
    expect(a.text).toContain('class="activity-block"'); // still renders the activity block
  });
});

describe('offboarding invariants — disable user', () => {
  it('sets status=disabled, revokes sessions, and evicts the decision cache', async () => {
    const res = await request(appAs(admin)).post(`/admin/users/${targetId}/disable`);

    expect(res.status).toBe(302); // redirect back with a flash message

    // status flipped to disabled
    const statusUpdate = h.updateOne.mock.calls.find((c) => c[1]?.$set?.status === 'disabled');
    expect(statusUpdate).toBeTruthy();

    // active sessions revoked + cache evicted immediately (no waiting out the TTL)
    expect(h.destroyUserSessions).toHaveBeenCalledOnce();
    expect(h.evictUser).toHaveBeenCalledWith(String(targetId));
  });
});

describe('email rules — edit description', () => {
  const ruleId = new ObjectId();

  it('updates the description and redirects', async () => {
    h.ruleFindOne.mockResolvedValue({ _id: ruleId, type: 'domain', pattern: 'example.com', status: 'active', description: 'old' });
    const res = await request(appAs(admin))
      .post(`/admin/email-rules/${ruleId}/description`)
      .type('form')
      .send({ description: '  new note  ' });
    expect(res.status).toBe(302);
    expect(h.ruleUpdateOne).toHaveBeenCalledWith({ _id: expect.anything() }, { $set: { description: 'new note' } });
  });

  it('404s a missing rule without updating', async () => {
    h.ruleFindOne.mockResolvedValue(null);
    const res = await request(appAs(admin)).post(`/admin/email-rules/${ruleId}/description`).type('form').send({ description: 'x' });
    expect(res.status).toBe(404);
    expect(h.ruleUpdateOne).not.toHaveBeenCalled();
  });
});

describe('email rules — delete', () => {
  const ruleId = new ObjectId();

  it('deletes an existing rule and redirects', async () => {
    h.ruleFindOne.mockResolvedValue({ _id: ruleId, type: 'domain', pattern: 'example.com', status: 'active' });
    const res = await request(appAs(admin)).post(`/admin/email-rules/${ruleId}/delete`);
    expect(res.status).toBe(302);
    expect(h.ruleDeleteOne).toHaveBeenCalledWith({ _id: expect.anything() });
  });

  it('404s a missing rule without deleting', async () => {
    h.ruleFindOne.mockResolvedValue(null);
    const res = await request(appAs(admin)).post(`/admin/email-rules/${ruleId}/delete`);
    expect(res.status).toBe(404);
    expect(h.ruleDeleteOne).not.toHaveBeenCalled();
  });

  it('blocks a non-admin', async () => {
    const res = await request(appAs({ email: 'x@example.com', roles: ['staff'] }))
      .post(`/admin/email-rules/${ruleId}/delete`)
      .set('Accept', 'text/html');
    expect(res.status).toBe(403);
    expect(h.ruleDeleteOne).not.toHaveBeenCalled();
  });
});

describe('user delete — and superadmin protection', () => {
  it('deletes a normal user: revokes sessions, evicts, removes record', async () => {
    h.findOne.mockResolvedValue({ _id: targetId, email: 't@example.com', status: 'active', logto_user_id: null });
    const res = await request(appAs(admin)).post(`/admin/users/${targetId}/delete`);
    expect(res.status).toBe(302);
    expect(h.destroyUserSessions).toHaveBeenCalledOnce();
    expect(h.evictUser).toHaveBeenCalledWith(String(targetId));
    expect(h.userDeleteOne).toHaveBeenCalledOnce();
    expect(h.usageDeleteMany).toHaveBeenCalledWith({ user_id: expect.anything() }); // usage history dropped
  });

  it('refuses to delete the superadmin account', async () => {
    h.findOne.mockResolvedValue({ _id: targetId, email: SUPERADMIN, status: 'active', logto_user_id: 'lx' });
    const res = await request(appAs(admin)).post(`/admin/users/${targetId}/delete`);
    expect(res.status).toBe(302); // redirected with an error flash
    expect(h.userDeleteOne).not.toHaveBeenCalled();
    expect(h.destroyUserSessions).not.toHaveBeenCalled();
  });

  it('refuses to disable the superadmin account', async () => {
    h.findOne.mockResolvedValue({ _id: targetId, email: SUPERADMIN, status: 'active', logto_user_id: 'lx' });
    const res = await request(appAs(admin)).post(`/admin/users/${targetId}/disable`);
    expect(res.status).toBe(302);
    expect(h.updateOne).not.toHaveBeenCalled();
    expect(h.destroyUserSessions).not.toHaveBeenCalled();
  });
});

describe('role delete — and system_admin protection', () => {
  it('deletes a normal role and unassigns it from users', async () => {
    h.roleFindOne.mockResolvedValue({ key: 'sales', name: 'Sales', grants: [] });
    const res = await request(appAs(admin)).post('/admin/roles/sales/delete');
    expect(res.status).toBe(302);
    expect(h.userUpdateMany).toHaveBeenCalledWith({ roles: 'sales' }, expect.anything());
    expect(h.roleDeleteOne).toHaveBeenCalledOnce();
    expect(h.evictAll).toHaveBeenCalled();
  });

  it('refuses to delete the system_admin role', async () => {
    h.roleFindOne.mockResolvedValue({ key: 'system_admin', name: 'Admin', grants: [] });
    const res = await request(appAs(admin)).post('/admin/roles/system_admin/delete');
    expect(res.status).toBe(302);
    expect(h.roleDeleteOne).not.toHaveBeenCalled();
    expect(h.userUpdateMany).not.toHaveBeenCalled();
  });
});

describe('app delete — cleans references', () => {
  it('deletes the app and strips grants + overrides', async () => {
    h.appFindOne.mockResolvedValue({ key: 'demo', name: 'Demo', status: 'active' });
    const res = await request(appAs(admin)).post('/admin/apps/demo/delete');
    expect(res.status).toBe(302);
    expect(h.roleUpdateMany).toHaveBeenCalledWith({ 'grants.app': 'demo' }, expect.anything());
    expect(h.userUpdateMany).toHaveBeenCalledWith({ 'app_overrides.app': 'demo' }, expect.anything());
    expect(h.appDeleteOne).toHaveBeenCalledOnce();
    expect(h.usageDeleteMany).toHaveBeenCalledWith({ app_key: 'demo' }); // usage history dropped
    expect(h.evictAll).toHaveBeenCalled();
  });
});

describe('user profile edit', () => {
  it('updates name + department but never the email', async () => {
    const res = await request(appAs(admin))
      .post(`/admin/users/${targetId}/profile`)
      .type('form')
      .send({ name: 'New Name', department: 'Ops', email: 'attacker@evil.com' });
    expect(res.status).toBe(302);
    const set = h.updateOne.mock.calls.find((c) => c[1]?.$set?.name === 'New Name')?.[1].$set;
    expect(set).toMatchObject({ name: 'New Name', department: 'Ops' });
    expect(set).not.toHaveProperty('email'); // email is immutable
  });

  it('does not push to Logto when management is not configured', async () => {
    h.findOne.mockResolvedValue({ _id: targetId, email: 't@example.com', name: 'Old', status: 'active', logto_user_id: 'lx' });
    await request(appAs(admin)).post(`/admin/users/${targetId}/profile`).type('form').send({ name: 'New', department: '' });
    expect(h.mgmtUpdateUser).not.toHaveBeenCalled();
  });
});

describe('user profile edit — Logto name sync (push)', () => {
  beforeEach(() => h.managementConfigured.mockReturnValue(true));

  it('pushes a changed name to Logto for a linked user', async () => {
    h.findOne.mockResolvedValue({ _id: targetId, email: 't@example.com', name: 'Old', status: 'active', logto_user_id: 'logto-123' });
    const res = await request(appAs(admin)).post(`/admin/users/${targetId}/profile`).type('form').send({ name: 'New Name', department: 'Ops' });
    expect(res.status).toBe(302);
    expect(h.mgmtUpdateUser).toHaveBeenCalledWith('logto-123', { name: 'New Name' });
  });

  it('skips the Logto call when the name is unchanged', async () => {
    h.findOne.mockResolvedValue({ _id: targetId, email: 't@example.com', name: 'Same', status: 'active', logto_user_id: 'logto-123' });
    await request(appAs(admin)).post(`/admin/users/${targetId}/profile`).type('form').send({ name: 'Same', department: 'Ops' });
    expect(h.mgmtUpdateUser).not.toHaveBeenCalled();
  });

  it('skips the Logto call for an unlinked user', async () => {
    h.findOne.mockResolvedValue({ _id: targetId, email: 't@example.com', name: 'Old', status: 'active', logto_user_id: null });
    await request(appAs(admin)).post(`/admin/users/${targetId}/profile`).type('form').send({ name: 'New', department: '' });
    expect(h.mgmtUpdateUser).not.toHaveBeenCalled();
  });

  it('still saves locally and warns when the Logto push fails', async () => {
    h.findOne.mockResolvedValue({ _id: targetId, email: 't@example.com', name: 'Old', status: 'active', logto_user_id: 'logto-123' });
    h.mgmtUpdateUser.mockRejectedValue(new Error('boom'));
    const res = await request(appAs(admin)).post(`/admin/users/${targetId}/profile`).type('form').send({ name: 'New', department: '' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('lvl=warning');
    // local name write happened before the (failed) push
    expect(h.updateOne.mock.calls.some((c) => c[1]?.$set?.name === 'New')).toBe(true);
  });
});

describe('role edit + rename', () => {
  it('edits name/description without touching the key', async () => {
    h.roleFindOne.mockResolvedValue({ key: 'sales', name: 'Sales', grants: [] });
    const res = await request(appAs(admin)).post('/admin/roles/sales/edit').type('form').send({ name: 'Sales Team', description: 'd' });
    expect(res.status).toBe(302);
    expect(h.roleUpdateOne).toHaveBeenCalledWith({ key: 'sales' }, { $set: expect.objectContaining({ name: 'Sales Team', description: 'd' }) });
    expect(h.roleDeleteOne).not.toHaveBeenCalled();
  });

  it('renames the key and cascades to every holder', async () => {
    h.roleFindOne.mockResolvedValueOnce({ key: 'sales', name: 'Sales', grants: [] }); // the role being renamed
    h.roleFindOne.mockResolvedValueOnce(null); // new key is free
    h.userUpdateMany.mockResolvedValue({ modifiedCount: 2 });
    const res = await request(appAs(admin)).post('/admin/roles/sales/rename').type('form').send({ new_key: 'sales_team' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/admin/roles/sales_team');
    expect(h.roleUpdateOne).toHaveBeenCalledWith({ key: 'sales' }, { $set: expect.objectContaining({ key: 'sales_team' }) });
    expect(h.userUpdateMany).toHaveBeenCalledWith({ roles: 'sales' }, { $set: expect.objectContaining({ 'roles.$': 'sales_team' }) });
    expect(h.evictAll).toHaveBeenCalled();
  });

  it('refuses to rename the system_admin role', async () => {
    h.roleFindOne.mockResolvedValue({ key: 'system_admin', name: 'Admin', grants: [] });
    const res = await request(appAs(admin)).post('/admin/roles/system_admin/rename').type('form').send({ new_key: 'whatever' });
    expect(res.status).toBe(302);
    expect(h.roleUpdateOne).not.toHaveBeenCalled();
    expect(h.userUpdateMany).not.toHaveBeenCalled();
  });

  it('rejects renaming onto an existing key', async () => {
    h.roleFindOne.mockResolvedValueOnce({ key: 'sales', name: 'Sales', grants: [] });
    h.roleFindOne.mockResolvedValueOnce({ key: 'ops', name: 'Ops', grants: [] }); // target exists
    const res = await request(appAs(admin)).post('/admin/roles/sales/rename').type('form').send({ new_key: 'ops' });
    expect(res.status).toBe(302);
    expect(h.roleUpdateOne).not.toHaveBeenCalled();
  });
});

describe('app rename — cascades all references', () => {
  it('rewrites the key on the app, grants, overrides and usage rows', async () => {
    h.appFindOne.mockResolvedValueOnce({ key: 'demo', name: 'Demo', status: 'active' }); // the app
    h.appFindOne.mockResolvedValueOnce(null); // new key is free
    const res = await request(appAs(admin)).post('/admin/apps/demo/rename').type('form').send({ new_key: 'demo_renamed' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/admin/apps/demo_renamed');
    expect(h.appUpdateOne).toHaveBeenCalledWith({ key: 'demo' }, { $set: expect.objectContaining({ key: 'demo_renamed', base_path: '/apps/demo_renamed' }) });
    expect(h.roleUpdateMany).toHaveBeenCalledWith({ 'grants.app': 'demo' }, expect.anything(), expect.objectContaining({ arrayFilters: expect.anything() }));
    expect(h.userUpdateMany).toHaveBeenCalledWith({ 'app_overrides.app': 'demo' }, expect.anything(), expect.objectContaining({ arrayFilters: expect.anything() }));
    expect(h.usageUpdateMany).toHaveBeenCalledWith({ app_key: 'demo' }, { $set: { app_key: 'demo_renamed' } });
    expect(h.evictAll).toHaveBeenCalled();
  });

  it('rejects an invalid new key without writing', async () => {
    h.appFindOne.mockResolvedValueOnce({ key: 'demo', name: 'Demo', status: 'active' });
    const res = await request(appAs(admin)).post('/admin/apps/demo/rename').type('form').send({ new_key: 'Bad Key' });
    expect(res.status).toBe(302);
    expect(h.appUpdateOne).not.toHaveBeenCalled();
  });
});

describe('POST /admin/users/import — batch user import', () => {
  // The success path renders a result view, so it uses renderApp (real i18n +
  // EJS) rather than appAs, which only handles redirects.
  function csvBuf(rows: (string | number)[][]): Buffer {
    return Buffer.from(rows.map((row) => row.map((cell) => String(cell)).join(',')).join('\n'), 'utf8');
  }
  const HEADER: (string | number)[] = ['Email', 'Name'];

  beforeEach(() => {
    h.findOne.mockResolvedValue(null); // no existing user, by default, for import rows
  });

  it('starts an enhanced CSV import as a job and echoes its exact ID', async () => {
    const job = { id: String(targetId), status: 'queued', processed: 0, total: 1 };
    h.createImportJob.mockResolvedValue(job);
    const res = await request(renderApp(admin)).post('/admin/users/import')
      .set('X-Menagerai-Enhance', '1').set('Idempotency-Key', 'import-123')
      .field('auto_rule', 'on').field('role', 'ext_viewer')
      .attach('file', csvBuf([HEADER, ['one@outside.com', 'One']]), 'roster.csv');
    expect(res.status).toBe(202);
    expect(res.body).toEqual(job);
    expect(h.createImportJob).toHaveBeenCalledWith([{ email: 'one@outside.com', name: 'One' }],
      { role: 'ext_viewer', autoRule: true, source: 'roster.csv' }, 'admin1', 'import-123');
    expect(h.userInsertOne).not.toHaveBeenCalled();
  });
  it('polls and resumes the exact import job behind the admin boundary', async () => {
    const id = String(targetId); const job = { id, status: 'paused' };
    h.getImportJob.mockResolvedValue(job); h.resumeImportJob.mockResolvedValue({ ...job, status: 'queued' });
    expect((await request(appAs(admin)).get(`/admin/import-jobs/${id}`)).body).toEqual(job);
    expect(h.getImportJob).toHaveBeenCalledWith(id);
    const resumed = await request(appAs(admin)).post(`/admin/import-jobs/${id}/resume`);
    expect(resumed.status).toBe(202);
    expect(resumed.body.status).toBe('queued');
    expect(h.resumeImportJob).toHaveBeenCalledWith(id, 'admin1');
    const forbidden = await request(appAs({ roles: ['staff'] })).get(`/admin/import-jobs/${id}`);
    expect(forbidden.status).toBe(403);
  });

  it('(a) out-of-pattern email + auto_rule on → creates an exact rule then the user with the ext_ role', async () => {
    h.roleFindOne.mockResolvedValue({ key: 'ext_viewer', name: 'External Viewer' });
    const buf = csvBuf([HEADER, ['ext1@outside.com', 'Ext One']]);
    const res = await request(renderApp(admin))
      .post('/admin/users/import')
      .field('auto_rule', 'on')
      .field('role', 'ext_viewer')
      .attach('file', buf, 'roster.csv');
    expect(res.status).toBe(200);
    expect(h.ruleInsertOne).toHaveBeenCalledWith(expect.objectContaining({
      type: 'exact', pattern: 'ext1@outside.com', status: 'active',
      // provenance: "bulk import · <file> · <date>"
      description: expect.stringContaining('bulk import · roster.csv · '),
    }));
    expect(h.userInsertOne).toHaveBeenCalledWith(expect.objectContaining({ email: 'ext1@outside.com', source: 'import', roles: ['ext_viewer'] }));
  });

  it('(b) auto_rule off → out-of-pattern row is skipped (no rule, no user)', async () => {
    const buf = csvBuf([HEADER, ['ext2@outside.com', 'Ext Two']]);
    const res = await request(renderApp(admin))
      .post('/admin/users/import')
      .field('role', '')
      .attach('file', buf, 'roster.csv');
    expect(res.status).toBe(200);
    expect(h.ruleInsertOne).not.toHaveBeenCalled();
    expect(h.userInsertOne).not.toHaveBeenCalled();
  });

  it('(c) existing email is skipped', async () => {
    h.userFind.mockReturnValue({ project: () => ({ toArray: async () => [{ email: 'dupe@outside.com' }] }) });
    const buf = csvBuf([HEADER, ['dupe@outside.com', 'Dupe']]);
    const res = await request(renderApp(admin))
      .post('/admin/users/import')
      .field('auto_rule', 'on')
      .attach('file', buf, 'roster.csv');
    expect(res.status).toBe(200);
    expect(h.userInsertOne).not.toHaveBeenCalled();
  });

  it('(e) SECURITY: a non-ext_ role in the body is rejected — nothing is created', async () => {
    h.roleFindOne.mockResolvedValue({ key: 'system_admin', name: 'Admin' }); // exists, but not ext_
    const buf = csvBuf([HEADER, ['ext3@outside.com', 'Ext Three']]);
    const res = await request(renderApp(admin))
      .post('/admin/users/import')
      .field('auto_rule', 'on')
      .field('role', 'system_admin')
      .attach('file', buf, 'roster.csv');
    expect(res.status).toBe(302); // flash redirect, not a render
    expect(res.headers.location).toContain('/admin/users/import');
    expect(h.userInsertOne).not.toHaveBeenCalled();
    expect(h.ruleInsertOne).not.toHaveBeenCalled();
  });

  it('rejects when no file is uploaded', async () => {
    const res = await request(renderApp(admin)).post('/admin/users/import').field('auto_rule', 'on');
    expect(res.status).toBe(302);
    expect(h.userInsertOne).not.toHaveBeenCalled();
  });
});


describe('batched access previews', () => {
  it('uses fetched roles and apps without per-app decision IO', async () => {
    const { decide } = await import('../src/decide');
    vi.mocked(decide).mockClear();
    h.findOne.mockResolvedValue({ _id: targetId, email: 't@example.com', status: 'active', roles: ['staff'] });
    h.roleFind.mockReturnValue({ sort: () => ({ toArray: async () => [
      { key: 'staff', grants: [{ app: 'yes' }] }, { key: 'other', grants: [{ app: 'no' }] },
    ] }) });
    h.appFind.mockReturnValue({ sort: () => ({ toArray: async () => [
      { key: 'yes', status: 'active', name: 'Yes' }, { key: 'no', status: 'active', name: 'No' },
    ] }) });
    const app = appAs(admin);
    app.response.render = function (_view: string, model: unknown) { return this.json(model); } as never;
    const res = await request(app).get(`/admin/users/${targetId}`);
    expect(res.status).toBe(200);
    expect(res.body.access).toEqual([{ app: 'yes', allowed: true }, { app: 'no', allowed: false }]);
    expect(decide).not.toHaveBeenCalled();
    expect(h.roleFind).toHaveBeenCalledTimes(1);
  });
  it('loads roles once for all app users and retains deny/status precedence', async () => {
    const { decide } = await import('../src/decide');
    vi.mocked(decide).mockClear();
    h.appFindOne.mockResolvedValue({ key: 'demo', status: 'active' });
    h.userFind.mockReturnValue({ toArray: async () => [
      { email: 'yes', status: 'active', roles: ['staff'] },
      { email: 'no', status: 'active', roles: ['other'] },
      { email: 'deny', status: 'active', roles: ['staff'], app_overrides: [{ app: 'demo', effect: 'deny' }] },
      { email: 'disabled', status: 'disabled', roles: ['staff'] },
    ] });
    h.roleFind.mockReturnValue({ toArray: async () => [{ key: 'staff', grants: [{ app: 'demo' }] }] });
    const app = appAs(admin);
    app.response.render = function (_view: string, model: unknown) { return this.json(model); } as never;
    const res = await request(app).get('/admin/apps/demo');
    expect(res.status).toBe(200);
    expect(res.body.access).toEqual([{ email: 'yes' }]);
    expect(decide).not.toHaveBeenCalled();
    expect(h.roleFind).toHaveBeenCalledTimes(1);
  });
});


describe('fragment lifecycle budget', () => {
  function response() {
    const res = Object.assign(new EventEmitter(), {
      destroyed: false, writableEnded: false,
      status: vi.fn(), send: vi.fn(), render: vi.fn(),
    });
    res.status.mockReturnValue(res); res.send.mockReturnValue(res);
    return res;
  }
  it('bounds the whole build and suppresses late model rendering', async () => {
    vi.useFakeTimers();
    try {
      const res = response(); let finish!: (value: object) => void;
      const building = new Promise<object>((resolve) => { finish = resolve; });
      const sent = sendLlmFragment(res as never, 'partial', () => building);
      await vi.advanceTimersByTimeAsync(60000);
      await sent;
      expect(res.status).toHaveBeenCalledWith(504);
      finish({ late: true }); await Promise.resolve();
      expect(res.render).not.toHaveBeenCalled();
      expect(res.send).toHaveBeenCalledTimes(1);
      expect(res.listenerCount('close')).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it('stops a disconnected viewer without cancelling the shared build', async () => {
    const res = response(); let finish!: (value: object) => void;
    const building = new Promise<object>((resolve) => { finish = resolve; });
    const sent = sendLlmFragment(res as never, 'partial', () => building);
    res.destroyed = true; res.emit('close');
    await sent;
    finish({ complete: true }); await building;
    expect(res.render).not.toHaveBeenCalled();
    expect(res.send).not.toHaveBeenCalled();
    expect(res.listenerCount('close')).toBe(0);
  });
  it('includes asynchronous template rendering in the total fragment deadline', async () => {
    vi.useFakeTimers();
    try {
      const res = response(); let render!: (error: null, html: string) => void;
      res.render.mockImplementation((_view, _model, callback) => { render = callback; });
      const sent = sendLlmFragment(res as never, 'partial', async () => ({ ok: true }));
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(60000);
      await sent;
      expect(res.status).toHaveBeenCalledWith(504);
      render(null, 'late html'); await Promise.resolve();
      expect(res.send).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});
