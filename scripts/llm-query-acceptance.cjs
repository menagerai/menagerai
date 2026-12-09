// Compiled adapter + real loopback HTTP + synthetic rows only; never a live gateway.
// Build first: npm run build && node scripts/llm-query-acceptance.cjs
// Optional controlled comparison: --strategy=forward|sliding --delay-ms=50
const assert = require('node:assert/strict');
const http = require('node:http');
const { performance } = require('node:perf_hooks');
const { parseArgs } = require('node:util');

async function main() {
  const { values } = parseArgs({ options: {
    strategy: { type: 'string', default: 'sliding' },
    'delay-ms': { type: 'string', default: '0' },
  } });
  const strategy = values.strategy;
  const delayMs = Number(values['delay-ms']);
  assert(['forward', 'sliding'].includes(strategy));
  assert(Number.isSafeInteger(delayMs) && delayMs >= 0 && delayMs <= 1000);
  const count = 49_900;
  const dayMs = 86_400_000;
  const oldest = Math.floor(Date.now() / dayMs) * dayMs - 149 * dayMs;
  const rows = Array.from({ length: count }, (_, i) => ({
    request_id: `synthetic-${i}`,
    startTime: new Date(oldest + Math.floor(i * 140 * dayMs / count)).toISOString(),
    api_key: `hash-${i % 3}`, end_user: i % 7 ? `user-${i % 13}` : null,
    user: `owner-${i % 5}`, spend: (i % 17 + 1) / 1024, total_tokens: 128 + i % 10,
  }));
  const names = ['alpha', 'beta', 'gamma'];
  const key = ['synthetic', 'management'].join('-');
  const requests = [];
  const windows = new Map();
  let responseBytes = 0, returnedRows = 0, activeSpend = 0, peakSpend = 0;
  let serverError;
  function bound(value) {
    assert(value && /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?$/.test(value));
    return Date.parse(value.length === 10 ? value + 'T00:00:00Z' : value.replace(' ', 'T') + 'Z');
  }
  const server = http.createServer((req, res) => {
    (async () => {
      if (req.headers.authorization !== 'Bearer ' + key) { res.writeHead(401).end(); return; }
      const u = new URL(req.url, 'http://localhost'); requests.push(u);
      let result, window;
      if (u.pathname === '/key/list') {
        assert.equal(u.searchParams.get('size'), '100');
        result = { keys: names.map((key_alias, i) => ({ token: `hash-${i}`, key_alias })), total_pages: 1 };
      } else if (u.pathname === '/spend/logs/v2') {
        assert.equal(u.searchParams.get('page_size'), '1000');
        assert.equal(u.searchParams.get('sort_by'), 'startTime');
        assert.equal(u.searchParams.get('sort_order'), 'asc');
        const page = Number(u.searchParams.get('page'));
        const start = u.searchParams.get('start_date');
        const lo = bound(start), hi = bound(u.searchParams.get('end_date'));
        assert(hi > Date.parse(rows.at(-1).startTime));
        const filtered = rows.filter(row => { const ms = Date.parse(row.startTime); return ms >= lo && ms <= hi; });
        const total = Math.min(filtered.length, 10000);
        result = { data: filtered.slice((page - 1) * 1000, page * 1000), total,
          total_pages: Math.ceil(total / 1000), total_is_capped: filtered.length > 10000, page, page_size: 1000 };
        returnedRows += result.data.length;
        if (!windows.has(start)) windows.set(start, { calls: 0, active: 0, peak: 0 });
        window = windows.get(start); window.calls++; window.active++;
        window.peak = Math.max(window.peak, window.active);
        activeSpend++; peakSpend = Math.max(peakSpend, activeSpend);
      } else { res.writeHead(404).end(); return; }
      try {
        // Explicit endpoint-delay simulation, not measured production/network latency.
        if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
        const body = JSON.stringify(result); responseBytes += Buffer.byteLength(body);
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(body);
      } finally { if (window) { window.active--; activeSpend--; } }
    })().catch(error => { serverError = error; res.writeHead(500).end('Synthetic acceptance failure'); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const envNames = ['TZ', 'LLM_PROXY_VENDOR', 'LLM_PROXY_BASE_URL', 'LLM_PROXY_MGMT_API_KEY', 'LLM_PROXY_USER_KEY', 'LLM_PROXY_MAX_PAGES', 'LLM_PROXY_TIMEOUT_MS'];
  const saved = Object.fromEntries(envNames.map(k => [k, process.env[k]]));
  let restorePagination;
  try {
    Object.assign(process.env, { TZ: 'Asia/Shanghai', LLM_PROXY_VENDOR: 'litellm',
      LLM_PROXY_BASE_URL: `http://127.0.0.1:${server.address().port}`, LLM_PROXY_MGMT_API_KEY: key,
      LLM_PROXY_USER_KEY: 'end_user', LLM_PROXY_MAX_PAGES: '50', LLM_PROXY_TIMEOUT_MS: '60000' });
    // Test-only substitution compares the actual compiled forward reader through
    // the same adapter/HTTP fixture. No production configuration switch is added.
    const pagination = require('../dist/llm-pagination.js');
    if (strategy === 'forward') {
      const original = pagination.readSlidingSpendPages;
      pagination.readSlidingSpendPages = (get, consume, options) => pagination.readSpendPages(
        page => get(page, options.startDate), consume, options);
      restorePagination = () => { pagination.readSlidingSpendPages = original; };
    }
    const llm = require('../dist/llm.js');
    const since = new Date(oldest).toISOString().slice(0, 10);
    const expectedApps = new Map(), expectedUsers = new Map(), expectedDaily = new Map();
    function add(map, identity, row) {
      if (!identity) return;
      const value = map.get(identity) || { spend: 0, tokens: 0 };
      value.spend += row.spend; value.tokens += row.total_tokens; map.set(identity, value);
    }
    for (const row of rows) {
      const app = names[Number(row.api_key.slice(-1))];
      add(expectedApps, app, row); add(expectedUsers, row.end_user, row);
      if (app === 'alpha') {
        const day = new Date(Date.parse(row.startTime) + 8 * 3_600_000).toISOString().slice(0, 10);
        add(expectedDaily, day, row);
      }
    }
    const start = performance.now();
    const [apps, users] = await Promise.all([llm.fetchAllAppLlmTotals(since, since), llm.fetchAllUserLlmTotals(since, since)]);
    const elapsed = performance.now() - start;
    assert.ifError(serverError);
    assert.deepEqual(apps, expectedApps); assert.deepEqual(users, expectedUsers);
    const daily = await llm.fetchAppLlmDaily('alpha', since);
    assert.deepEqual(daily, [...expectedDaily].sort(([a], [b]) => a.localeCompare(b)).map(([day, v]) => ({ day, spend: v.spend, totalTokens: v.tokens })));
    const spendCalls = requests.filter(u => u.pathname === '/spend/logs/v2').length;
    const aliasCalls = requests.filter(u => u.pathname === '/key/list').length;
    const maxPage = Math.max(...requests.filter(u => u.pathname === '/spend/logs/v2').map(u => Number(u.searchParams.get('page'))));
    assert.equal(spendCalls, 50); assert.equal(aliasCalls, 1);
    assert.equal(requests.length, 51, 'warm daily lookup must reuse the complete snapshot');
    assert(peakSpend <= 3);
    const rebasedWindowsAtPeak3 = [...windows.values()].slice(1).filter(w => w.peak === 3).length;
    if (strategy === 'sliding') {
      assert(windows.size > 1); assert(maxPage <= 11); assert(returnedRows > count);
      if (delayMs) assert(rebasedWindowsAtPeak3 > 0, 'parallel requests must renew after rebasing');
    } else { assert.equal(windows.size, 1); assert.equal(returnedRows, count); }
    if (delayMs) assert.equal(peakSpend, 3);
    console.log(JSON.stringify({ label: 'compiled adapter / real local HTTP / synthetic rows / controlled endpoint delay',
      strategy, controlledDelayMs: delayMs, rows: count, spendCalls, aliasCalls, responseBytes,
      returnedRows, discardedOverlapRows: returnedRows - count, windows: windows.size, maxPage,
      peakSpendRequests: peakSpend, rebasedWindowsAtPeak3, localElapsedMs: Math.round(elapsed),
      appTotalsExact: true, endUserTotalsExact: true, shanghaiDailyExact: true, warmCalls: 0 }));
    llm.clearLlmCache();
  } finally {
    restorePagination?.();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    for (const k of envNames) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
