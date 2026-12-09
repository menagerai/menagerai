/* Disposable local MongoDB index/read/write-cost probe; no production hosts. */
const { MongoClient, ObjectId } = require('mongodb');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const assert = require('node:assert/strict');
const uri = process.env.MONGODB_CONN_STR || 'mongodb://127.0.0.1:27017';
if (!/^mongodb:\/\/(?:127\.0\.0\.1|localhost|menagerai-perf-mongo)(?::\d+)?\/?$/.test(uri)) throw new Error('Index probe requires isolated local MongoDB');
const client = new MongoClient(uri), name = 'menagerai_performance_test_' + randomUUID().replace(/-/g, '');
function median(values) { return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]; }
function stats(plan) {
  let docs = 0, keys = 0; const indexes = new Set();
  function visit(value) { if (!value || typeof value !== 'object') return; if (typeof value.totalDocsExamined === 'number') docs = Math.max(docs, value.totalDocsExamined); if (typeof value.totalKeysExamined === 'number') keys = Math.max(keys, value.totalKeysExamined); if (value.indexName) indexes.add(value.indexName); Object.values(value).forEach(visit); }
  visit(plan); return { docs_examined: docs, keys_examined: keys, indexes: [...indexes] };
}
(async () => {
  await client.connect(); const db = client.db(name), results = { baseline: [], day_index: [] };
  try {
    for (let run = 0; run < 5; run++) for (const kind of run % 2 ? ['day_index', 'baseline'] : ['baseline', 'day_index']) {
      const collection = db.collection(kind + '_' + run);
      await collection.createIndex({ user_id: 1, app_key: 1, day: 1 }, { unique: true });
      await collection.createIndex({ app_key: 1, day: 1 }); await collection.createIndex({ user_id: 1, day: 1 });
      const now = new Date();
      await collection.insertMany(Array.from({ length: 5000 }, (_, i) => ({ user_id: new ObjectId(), app_key: 'app' + i % 30, day: i < 4950 ? '2020-01-01' : '2026-12-09', first_at: now, last_at: now })));
      let build = 0;
      if (kind === 'day_index') { const start = performance.now(); await collection.createIndex({ day: 1 }); build = performance.now() - start; }
      const pipeline = [{ $match: { day: { $gte: '2026-12-01' } } }, { $group: { _id: '$app_key', active: { $sum: 1 } } }];
      const rows = await collection.aggregate(pipeline).toArray(); assert.equal(rows.reduce((n, row) => n + row.active, 0), 50);
      const plan = stats(await collection.aggregate(pipeline).explain('executionStats'));
      if (kind === 'day_index') { assert.ok(plan.indexes.includes('day_1')); assert.equal(plan.docs_examined, 50); }
      const newRows = Array.from({ length: 200 }, () => ({ user_id: new ObjectId(), app_key: 'new', day: '2026-12-09' }));
      const start = performance.now();
      for (const filter of newRows) await collection.updateOne(filter, { $setOnInsert: { ...filter, first_at: now }, $set: { last_at: now } }, { upsert: true });
      const write = performance.now() - start, sizes = await db.command({ collStats: collection.collectionName });
      results[kind].push({ upsert_200_ms: write, index_build_ms: build, extra_index_bytes: sizes.indexSizes.day_1 || 0, ...plan });
    }
    const summary = Object.fromEntries(Object.entries(results).map(([key, rows]) => [key, { runs: rows.length, median_upsert_200_ms: Math.round(median(rows.map((r) => r.upsert_200_ms)) * 100) / 100, median_index_build_ms: Math.round(median(rows.map((r) => r.index_build_ms)) * 100) / 100, median_extra_index_bytes: median(rows.map((r) => r.extra_index_bytes)), query_plan: rows[0] }]));
    console.log(JSON.stringify({ synthetic: true, runtime: process.version, history_rows: 5000, matching_rows: 50, fresh_upserts_per_run: 200, summary }));
  } finally { await db.dropDatabase(); await client.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
