# Menagerai: systemic performance audit

## Executive assessment

The code contains recurring performance-design problems rather than one isolated slow screen: per-item authorization I/O, raw-data rather than derived-result caching, repeated analytics construction, weak workload admission, and a SQLite adapter that exposes database-like operations without pushing much of the work into SQL.

This does not establish that the entire architecture needs replacement. The existing pure authorization function, service layer, and shared LLM-pull machinery provide useful foundations for focused changes.

## Baseline and scope

- Upstream Menagerai main: `b7406317ba2e470fb083d89f21cfc3a0f0da3d0f`, resolved against the remote branch during the audit.
- SQLite-specific findings apply only to deployments using that backend; MongoDB deployments have different query execution characteristics.
- Inspected routes, services, storage adapters, authentication, caches, usage/LLM analytics, templates, and relevant test definitions.
- No production mutations, browser sessions, installs, builds, full application tests, commits, pushes or deployments. Ran only isolated synthetic formatting and in-memory SQL diagnostics, described below. This document records the pre-implementation audit.

## Highest-priority inherited findings

### 1. Authorization is repeatedly resolved inside presentation loops

**Evidence:** `src/routes/admin.ts:401–420,601–616`; `src/routes/portal.ts:64–87`; `src/decide.ts:18–55,66–71`.

The user editor, app editor, and ordinary launcher each invoke `decide()` once per item. `decide()` reloads roles every time and resolves an app through its cache even when the caller already fetched the app documents.

For an active user and A active apps, user-detail and launcher rendering introduce A sequential role queries; cold app-cache misses can add A app reads. App-detail rendering introduces one sequential role query for each active user. A directory of 30 apps or 100 users introduces that many serial role queries. These are illustrative counts.

**Impact:** normal navigation grows with directory size in serial I/O stages. Saving settings redirects through the same expensive detail routes.

**Fix:** load one authorization context per request: user, applicable roles, and required app documents; evaluate with `decideFrom()`. Batch role reads for app-to-user previews. Preserve inactive-app/account gates and explicit-deny precedence. Merely wrapping the loop in `Promise.all` retains redundant queries and can create pool pressure.

### 2. Batch access checking amplifies requests without a workload limit

**Evidence:** `src/routes/access.ts:18–33,48–55`; `src/app.ts:66`.

The batch endpoint runs an unrestricted `Promise.all` over the submitted array. Every item reloads the same user and roles; repeated app identifiers are not deduplicated. The body-size limit is not an appropriate item/concurrency limit.

**Impact:** N items can create N user reads, N role reads and concurrent cold app reads. On MongoDB this can pressure the connection pool; on SQLite the work executes synchronously on the event loop. Actual endpoint traffic was not measured.

**Fix:** validate and cap a string array, deduplicate work, resolve user/roles once, bulk-load distinct apps, and restore original result ordering. Add appropriate request admission/rate limits. No dedicated access-route/batch tests were found in the checked-in test tree.

### 3. Warm LLM caching still repeats expensive raw-log computation

**Evidence:** `src/llm.ts:153–167,175–199,204–254`; `src/routes/admin.ts:226–229,272–286`; `src/usage.ts:10–16`.

The cache shares raw log pulls, not normalized days or per-identity aggregates. App/user totals separately scan the rows; every displayed card filters the entire row array again and rebuckets matching records. Eligible records repeatedly parse timestamps and construct timezone formatters.

**Impact:** approximately O((C + 2)R) raw-row visits per populated LLM dashboard fragment for C cards and R rows, even on a fully warm network cache. Concurrent viewers share the fetch but repeat derived computation on the server event loop. Production CPU impact remains unprofiled.

**Fix:** build one generation-scoped derived snapshot per successful pull: normalized business day, app/user daily maps and totals. Share that computation as well as the download, preserving alias mapping, window boundaries and candidate-only boost normalization.

### 4. Expired raw-log cache entries can remain retained for weeks

**Evidence:** `src/llm.ts:47–65,100–104`; `src/ttl-cache.ts:4–28`; `src/config.ts:143–147`.

TTL expiration deletes an entry only when that key is looked up. Global pruning occurs only after capacity overflow. Historical-window cache keys change with the date, so yesterday's key may never be looked up again. Its expired promise still retains its full resolved array.

**Impact:** a 60-second TTL is not a 60-second memory-retention guarantee. The raw-row cache permits 64 entries; under default 50-page, 1,000-row-page bounds, that is a theoretical 3.2 million row slots if all entries reach the cap. This is bounded retention, not an unbounded leak or observed production memory usage. Entries share no guarantee of byte-size limits.

**Fix:** prune expired entries on insertion or periodically; use a much smaller window cache and row/byte budget. Keep active pulls separate. Add a regression for expired keys that are never requested again.

### 5. Detail overlays fetch global history and silently truncate it

**Evidence:** `src/llm.ts:100–110,134–148,175–199`; `src/config.ts:147`; `src/routes/admin.ts:155–179,200–205`; `test/llm.test.ts:214–229`.

A single subject's overlay downloads all proxy spend rows for the requested history and filters locally. App attribution also retrieves paginated key objects. Reaching the configured pagination cap returns ordinary successful data without completeness metadata.

**Impact:** a small detail view can incur proxy-wide history cost. At larger volumes, visible totals/rankings may be incomplete while looking authoritative. Raising the cap increases network, CPU and memory cost rather than fixing the design.

**Fix:** expose completeness and warnings immediately. Prefer verified provider-side filters/aggregates where the contract supports them, or incrementally ingest historical day buckets. Preserve identity and timezone semantics. No provider endpoint replacement was assumed or tested in this audit.

### 6. Dashboard enrichment rebuilds work already done for initial HTML

**Evidence:** `src/routes/admin.ts:192–198,230–258,294–315`; `src/usage.ts:187–243,365–376`; `views/partials/foot.ejs:68–87`.

Both initial HTML and the subsequent LLM fragment rebuild rankings and per-card activity heatmaps. Each build uses 4 + C collection operations; with 12 populated default cards that is 16 per build, 32 across initial page and enrichment, excluding authentication. Each card independently generates identical day labels with fresh `Intl.DateTimeFormat` instances.

**Diagnostic:** in an isolated Node process, formatting 1,800 labels with a new formatter each time took 207.18 ms versus 5.09 ms with one reused formatter; output arrays were identical. This is a single synthetic sample on the agent host, not measured application response latency. The 1,800-label case corresponds to 12 populated cards at a 150-day configuration; upstream defaults to 365 days.

**Fix:** cache formatters by locale/timezone/options, share window labels, batch daily counts, and reuse a short-lived activity snapshot between initial and enriched rendering. Keep reranking when LLM data changes winners. LiteLLM network retrieval is already lazy and does not block the initial HTML.

## Additional inherited request-path and lifecycle findings

### 7. Authorization caches do not coalesce concurrent misses

**Evidence:** `src/decide.ts:66–105`; `src/routes/access.ts:18–24`; `test/cache.test.ts:22–67`.

Completed-value-only caches use get -> await I/O -> set. Concurrent cold callers can duplicate app/user/role/UserInfo work. An eviction during a pending load does not fence that load, which can subsequently repopulate an invalidated cache with an old result. This race was identified statically, not reproduced.

**Fix:** per-key in-flight promises, failure cleanup, completion-based TTL and invalidation generations. The LLM module already implements part of this pattern and has concurrency tests; authorization tests cover serial hits/TTL/eviction but not these races.

### 8. Cache invalidation is too broad in some places and incomplete in others

**Evidence:** `src/services/apps.ts:86–88,99–107,125–131`; `src/services/roles.ts:55–58`; `src/decide.ts:111–122`; split server entrypoints.

An ordinary app metadata update clears all local app/decision caches. Conversely, secret rotation does not evict its app cache; rename cascades can modify user documents without clearing the user cache. Caches are process-local, so web-process eviction does not immediately reach a separately running verifier.

**Impact:** unnecessary cold-cache reloads alongside consistency/security risks. This is not a reason to simply lengthen authorization TTLs.

**Fix:** define dependencies explicitly, use targeted invalidation where safe, fence in-flight loads, and provide cross-process versioning/invalidation if immediate propagation is required. Preserve current revocation guarantees and test split-process behavior.

### 9. Public gateway paths authenticate before checking their public bypass

**Evidence:** `src/app.ts:108–111`; `src/routes/gateway.ts:55–64`; `src/middleware/auth.ts:20–31`; `src/sessions.ts:58–65,114–116`.

Requests carrying a cookie can read session/user state even for a public app path. Missing/revoked cookies can cause a second session read solely to distinguish a tombstone. Cookie-less requests avoid this cost.

**Fix:** determine app/public-path status before identity resolution where semantics permit; return structured valid/revoked/missing/expired results from one session read. Do not remove the deliberate live-session check on protected paths just to improve benchmarks.

### 10. API-key last-used throttling does not throttle DB attempts

**Evidence:** `src/middleware/apiKeyAuth.ts:38–51`; `src/services/apiKeys.ts:71–77`.

Every successful keyed request calls `updateOne`; its predicate only prevents changing the timestamp within the interval. A nonmatching update remains a database operation.

**Fix:** use the already-loaded key's timestamp to skip unnecessary calls, retain the conditional DB predicate for worker races, and optionally coalesce pending touches. Do not remove current owner/status/admin checks without equivalent revocation behavior.

### 11. Imports and management actions hold requests open on serial external work

**Evidence:** `src/services/users.ts:45–54,76–101,143–175,218–261`; `src/idp/logto.ts:13–29,45–78`; `src/api/registry.ts:65–75`.

Roster import fetches active email rules ONCE, then scans the in-memory rules for each row. It also performs per-row existence reads, inserts and serial IdP provisioning. Rule matching grows as O(N*E), with an additional quadratic component when auto-rule creation grows the list. There is no API schema row cap; the browser CSV route separately caps imports.

Management fetches have no explicit application-level abort deadline, and cold discovery/token refresh is not coalesced. This does not prove that lower-level libraries have no timeouts.

**Fix:** batch existing-user discovery, compile email-rule lookup sets, cap workloads, and implement resumable import jobs with bounded provisioning concurrency. Add total management-call deadlines and token-refresh single-flight. Queue only noncritical synchronization where appropriate; security-critical revocation and non-idempotent creation need explicit semantics.

### 12. Small edits trigger broad repeated work

**Evidence:** `src/flash.ts:20–27`; `src/routes/admin.ts:440–445,625–634`; `src/services/app-groups.ts:45–74`.

Form mutations redirect to full pages, repeating access previews and analytics. Group reorder/move rewrites every group's position sequentially, even for a one-position move.

**Fix:** optimize backend read paths first, then use explicit saved/error responses and targeted updates. Bulk-write ordering changes and update only changed positions when possible. Preserve usable non-JavaScript forms; server rendering itself is not the defect.

### 13. Dashboard indexes do not match global date-window queries

**Evidence:** `src/usage.ts:192–197,214–219`; `src/db.ts:67–71`.

Both ranking queries filter by day alone. Declared usage indexes lead with user_id or app_key, not day. The declaration lacks a day-leading index suited to these queries.

**Impact:** global ranking may scan substantially more index/data than a selective date-range query should. This is a source schema/query mismatch, not a verified production explain plan: live databases may have additional manually created indexes and optimizer choices vary.

**Fix:** obtain representative MongoDB explain plans first; evaluate a day-leading index or an aggregated/materialized activity snapshot. Account for additional write/storage cost rather than adding every conceivable index.

### 14. Top-N rankings fully sort all candidates

**Evidence:** `src/usage.ts:158–179,214–227`; `test/usage.test.ts:275–282`.

The app materializes candidates and sorts all E entries before returning a small display limit, including activity-only mode. User metadata is loaded for all candidates before selection.

**Fix:** an activity-only store-side fast path can help where tie-breaking and deleted-user behavior are preserved. Composite ranking still needs population peaks but can select winners with a bounded top-N heap. Lower priority for small directories than eliminating serial I/O.

## SQLite-specific upstream findings

### 15. Database-looking cursor operations do not push sort, limit or projection into SQL

**Evidence:** `src/store/sqlite.ts:97–109,112–135,159–178,204–225`; `src/db.ts:44–45`.

The adapter selects matching documents, parses/hydrates all of them, then sorts, limits and projects in JavaScript. findOne/updateOne/deleteOne also select all prefiltered matches before taking the first. Aggregation hydrates documents and groups/sorts synchronously in JS. Indexed ID equality can still be efficient; not every query is a full-table scan.

**Diagnostic:** in a synthetic in-memory SQLite database containing 10,000 audit documents, the adapter-shaped `SELECT id, doc FROM audit_logs WHERE 1` returned 10,000 rows to the application despite a UI limit of 200. An equivalent ORDER BY indexed created_at DESC LIMIT 200 returned 200 rows. EXPLAIN QUERY PLAN showed the adapter query scanning the table and the pushed-down equivalent using the timestamp index. No production data or application database was used.

**Impact:** recent-list cost grows with historical table size even when the UI displays only a fixed number of rows. Real indexes cannot compensate for absent SQL ordering/limiting. Hydration allocates complete object graphs before projection.

**Fix:** push supported filtering, sorting, limiting and projection into SQL; push common aggregations into SQL or provide purpose-built repository queries. Preserve Mongo/SQLite contract tests, types and ordering semantics. Add query-plan/rows-hydrated regression checks, not only output tests.

### 16. Async interfaces hide synchronous request blocking and unindexed cleanup

**Evidence:** `src/store/sqlite.ts:159–178,230–231,300–323`; `src/sessions.ts:83–90`; `src/usage.ts:42–64`.

better-sqlite3 and JS aggregation run synchronously even inside async methods. Calling an async write without awaiting it does not move this work off-thread. busy_timeout is 5 seconds, so lock contention can block a synchronous operation rather than yielding the event loop.

The sessions TTL-index call returns early as a no-op; the minute sweep deletes by json_extract(expires_at) without creating its own expiry index. Its actual scan was confirmed by EXPLAIN QUERY PLAN in a synthetic in-memory schema.

**Fix:** first eliminate scans and reduce write work; consider a dedicated DB worker for remaining expensive work where required. Give session cleanup an explicit indexed expiry representation and bounded batches. Merely adding more async/Promise.all wrappers does not make synchronous database calls concurrent.

## What is already sound

- Authorization semantics are centralized in the pure `decideFrom()` function, making batch evaluation feasible without reinventing policy.
- LLM data is lazy-loaded rather than placed directly on initial-page critical paths.
- LLM cold pulls already share in-flight promises, bound spend-page concurrency, enforce a total pagination/body deadline, and drain started workers before retries. Do not describe that code as wholly serial or unbounded.
- There are real app/user/decision caches, per-day usage-write suppression and database indexes. The problem is incomplete reuse, lifecycle and query fit, not absence of all optimization.
- Protected session validation deliberately supports revocation. Removing it is not an acceptable performance shortcut.

## Recommended order of work

1. Establish request query budgets and timing instrumentation with sanitized telemetry; measure representative launcher/user/app/dashboard routes.
2. Batch request-scoped authorization context across launcher, admin previews and batch access endpoint. Add operation-budget tests and bounded batch input.
3. Reuse formatters/day grids and derived LLM snapshots; reclaim expired caches and expose incomplete analytics.
4. Reuse dashboard activity work; examine MongoDB plans before changing indexes.
5. Repair cache concurrency/invalidation together, including split web/verifier propagation; then improve mutation responses and bound IdP/import workflows.
6. Address SQLite SQL pushdown, synchronous blocking and indexed cleanup as a separate backend workstream.

## Acceptance checks for an implementation

- Launcher/user-detail query count does not grow one roles query per app; app-detail does not grow one roles query per user.
- Batch input duplicates do not duplicate I/O and oversized arrays are rejected predictably.
- Authorization remains correct for inactive users/apps, explicit deny, overrides, role grants, revocation and renamed references.
- Concurrent cache misses share work; eviction prevents old pending results from repopulating caches; separate verifier sees changes within the intended guarantee.
- A warm LLM snapshot is not rescanned once per card/viewer, expired abandoned windows are reclaimed, and capped datasets display incompleteness.
- Dashboard initial/enrichment behavior remains lazy and query/CPU budgets are asserted on representative synthetic data.
- Imports expose bounded progress/failure semantics; management calls have defined deadlines without blind non-idempotent retries.
- SQLite recent-list work is bounded by displayed page size rather than total historical table size, with query plans and hydrated-row counts checked.

No source or deployment changes were made. All production magnitude statements beyond the preceding simple API timings remain unprofiled.
