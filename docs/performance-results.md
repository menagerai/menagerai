# Systemic performance implementation and verification

This change starts from [the source audit](performance-audit.md) and [the approved implementation plan](performance-plan.md). It is an incremental optimization of the existing server-rendered application, not a SPA rewrite or a deployment change.

## Coverage of the 16 findings

| # | Implemented response | Primary regression evidence |
|---|---|---|
| 1 | Launcher and admin authorization previews evaluate supplied apps and one roles snapshot instead of doing per-row policy I/O. | `authorization-performance`, `admin-route` |
| 2 | Access batches validate a 200-item limit, deduplicate DB inputs, and preserve result order and duplicate outputs. | `authorization-performance` |
| 3 | Spend is normalized once into identity/day indexes; app aliases are cached and covering windows reused. Completed snapshots are bounded, not 64 retained copies of raw history; a four-window LRU per index reuses warm totals without rescanning identity/day aggregates. | `llm`, `analytics-snapshot` |
| 4 | TTL caches reclaim expired keys proactively with one unref'ed timer per cache. | `auth-ttl-reclaim`, `cache` |
| 5 | Page/row/key limits reject incomplete analytics explicitly rather than displaying truncated totals; shared upstream work is concurrency-bounded, aborted on terminal failure, drained before retry, and briefly backed off. | `llm` |
| 6 | Dashboard activity uses grouped entity/day reads and identity lookups, shares five-second snapshots across initial/lazy renders, and reuses timezone formatters/day labels. | `analytics-snapshot`, `analytics-sqlite`, `usage` |
| 7 | Concurrent authoritative reads coalesce; generation fences prevent invalidated in-flight results from repopulating a cache. | `authorization-performance`, `cache`, `auth-policy-invalidation` |
| 8 | Policy changes use appropriate targeted invalidation; enforcement never reuses serial TTL policy results across web/verifier processes. | `auth-policy-invalidation`, `auth-cross-process` |
| 9 | Gateway resolves app status/public paths before session/identity work. Private access and revoked-session forced login retain their checks. | `gateway-listener`, `session-resolution-performance`, `auth-cross-process` |
| 10 | Fresh API-key timestamps skip redundant write attempts; the database update remains conditionally guarded. | `api-keys`, `authorization-performance` |
| 11 | IdP discovery/client/token requests single-flight with application deadlines; imports preload users/compiled rules, bound provisioning concurrency, and offer durable checkpointed jobs. | `idp-performance`, `services-performance`, `import-jobs`, `admin-route` |
| 12 | Selected safe admin forms update without rebuilding the page; native form flows remain available. Group reorder writes only changed slots, including sparse persisted positions. | `mutation-response`, `mutation-client`, `services-performance`, `app-groups` |
| 13 | A day-leading usage index matches global date-range analytics. | `db-performance`, production-image MongoDB explain acceptance |
| 14 | Top-N selection retains only a bounded heap, while computing normalization peaks over every eligible candidate and preserving deterministic ties. | `usage` |
| 15 | SQLite compiles supported predicates, projections, ordering, limits and grouped analytics into SQL. Unsupported shapes use the compatibility matcher instead of silently changing semantics. | `sqlite-performance`, `sqlite-store`, `analytics-sqlite` |
| 16 | SQLite creates real indexes for hot filters/cleanup and executes production DB work in a dedicated worker, with BSON-aware transport and bounded result hydration where SQL supports it. | `sqlite-worker`, `sqlite-performance`, `db-performance` |

Test names in the table refer to `test/<name>.test.ts`.

## Important boundaries and tradeoffs

- **Fresh authorization beats unsafe warm-cache hits.** The store contract has no transactional, shared policy revision. Enforcement therefore shares overlapping authoritative reads only, not serial TTL results. This fixes stale grants, inactive public apps, secret rotation and offboarding across processes without inventing an unsafe cache-coherence protocol. It does not promise fewer reads for an isolated, previously warm verifier request.
- **LiteLLM remains a global-history integration.** Expired, uncovered windows still require the provider's existing history endpoint. Covering-window reuse and derived indexes remove repeated overlapping/card work; no unsupported provider-side filters or incremental-ingestion database are claimed. The implementation retains at most two completed windows and two in-flight window pulls, with explicit 10,000-row and 5,000-key limits. Exceeding a limit produces an unavailable/incomplete overlay, not misleading financial totals.
- **Saves are progressively enhanced, not universally intercepted.** Profile/role assignments, app/group saves and ordering are admitted explicitly. Destructive actions, secret rotation and logout retain native navigation. The mutation client never automatically replays a timed-out POST. Explicit reorder changes coalesce only after confirmed success; failures reconcile via an authenticated read and keep feedback visible outside the hidden form. Permission-changing saves refresh authenticated, no-store preview fragments; refresh failure removes the outdated table and marks it stale.
- **Durable imports do not promise exactly-once external side effects.** Jobs checkpoint 25-row chunks and persist actor-scoped idempotency, progress, leases and states. A crash during an uncertain chunk requires review rather than blindly replaying provisioning calls. Paused jobs require explicit resume. The existing synchronous API/native form route remains supported. Jobs retain known local/IdP IDs and explicit uncertain outcomes for reconciliation; a provider timeout/rejection cannot be checkpointed as success. Worker/job limits are per process, not a fleet-wide quota. Polling starts only after successful non-demo preflight; demo reset fences and drains persisted imports before clearing job rosters/outcomes. Confirmed successful client imports rotate their operation key for the next explicit CSV; uncertain/active/review-needed operations retain identity. The pre-existing synchronous native-import/reset overlap is not claimed to be globally serialized by the persisted-job fence.
- **SQLite fallback is deliberate.** Unknown document shapes or unsupported query semantics may still scan; SQL pushdown is not applied when it would misrepresent array/null/type behavior. Synchronous direct-store access remains available for tests, while production uses the worker proxy.
- **No measured production click-speed claim.** Query budgets and isolated acceptance tests demonstrate removed work and runtime correctness. They are not browser interaction timings or representative production-load measurements. No browser, production deployment, or live load test is part of this verification.

## Reproducible verification

```sh
npm ci --registry=https://registry.npmjs.org/
CHROMIUM_BIN= npm test
npm run build
node scripts/performance-smoke.cjs
# With a disposable local MongoDB (no production connection string admitted):
MONGODB_CONN_STR=mongodb://127.0.0.1:27017 node scripts/performance-smoke.cjs
npm audit --registry=https://registry.npmjs.org/
git diff --check
```

The compiled-runtime acceptance script runs real loopback HTTP against the built modules using synthetic identities/data. It checks launcher/admin rendering, no-redirect profile saving and persisted readback, asynchronous CSV import to completion, immediate grant revocation, anonymous public-path access, rejected missing-CSRF saves with unchanged data, valid native session revocation, identity-keyed launcher admission, fresh permission previews, and idempotent optional-option imports on both stores. With MongoDB it additionally loads 5,000 synthetic history rows and verifies `day_1` is used by a real global date-range aggregate explain plan. It refuses remote MongoDB hosts, uses a uniquely named test database, and always uses in-memory SQLite. GitHub CI runs the script for both stores after building.

The final production Docker image was built under Node 22.23.5 and the same script exercised with SQLite (external networking disabled) and an isolated MongoDB 7 container/network. All 613 tests across 60 files also passed with the Node 22 builder dependencies and read-only test/view/Compose fixtures. The unmodified Docker CMD was exercised for all three entrypoints: each served its health endpoints and exited zero on SIGTERM after closing storage. A persisted queued-job probe also verified that failed configuration preflight does not claim the job or create a local user after the polling interval. These are synthetic runtime checks; the acceptance script is mounted read-only for image QA rather than added as a production route.

## Security findings addressed during PR review

The CI/security review exposed pre-existing CSRF, literal app-input validation and request-admission gaps; the new resume endpoint and SQLite regex support also inherited or extended those surfaces. This PR now rejects non-string/blank app selectors (including Mongo operators) before authorization reads, with a second guard at the app-cache boundary. Valid strings remain literal.

Cookie-authenticated browser POSTs use purpose-bound, session-derived CSRF proof: native forms carry a hidden token, enhanced/resume fetches send a token header, and the bounded native multipart parser validates before import effects. Profile session revocation and replacement of an authenticated demo identity are covered too. Header-only APIs do not acquire a cookie-CSRF requirement. Reload old open forms after rollout. The deliberately anonymous demo picker and legacy GET logout remain unchanged; pre-auth login-CSRF and forced-logout prevention are not claimed.

The explicitly approved `express-rate-limit` dependency provides process-local identity budgets for the launcher and single/batch access APIs. Rotation of tokens/forwarding headers cannot reset a verified identity budget. Defaults and tuning bounds are documented in README; this is not fleet-wide admission or protection of upstream authentication/other routes. Malformed provider subjects fail authentication without being negatively cached.

Import options are canonicalized before persistence and both retry comparisons, including already stored null/undefined option representations. Real BSON-codec regressions cover retries and insert-acknowledgement loss; compiled SQLite and MongoDB acceptance exercise repeated optional-option submissions. Explicit false remains distinct from an omitted setting.

## Authorized MongoDB driver security update

A separate dependency audit found the existing MongoDB driver 6.21.0 affected by `GHSA-qmhq-mh7j-xr7c` (SRV target validation) and `GHSA-77w5-j825-v4qm` (experimental timeout reply isolation). After explicit approval, this combined PR upgrades to MongoDB driver 7.10.0. Its dependencies require at least Node 20.19.0 for compatibility, but Node 20 reached end of life on April 30, 2026; after separate approval, Docker/CI move to Node 22 and the project declares Node >=22. No permissive SRV validator or experimental `timeoutMS` is introduced.

`mongodb-security` exercises the driver's actual DNS seed parser offline: the crafted redirect target resolves on the old driver and is rejected on the patched driver, while a valid seed remains accepted. This is a dependency-boundary regression; real-store HTTP acceptance covers application compatibility separately.

## Measured synthetic evidence

[Recorded results](performance-benchmarks.json) and the two `scripts/performance-{benchmark,index-probe}.cjs` probes use only generated identities and a disposable local MongoDB. The controlled HTTP comparison used Node 20.20.2 for both `b740631` and `fe5a160`, with 103 synthetic users, 30 apps and 5,000 usage rows. This isolates the application/driver changes before the separately approved production-runtime move to Node 22. Samples are small loopback server responses, not browser timings, production load capacity or a latency SLA.

| Warm server response | Baseline median | Optimized median | Samples per version |
|---|---:|---:|---:|
| User detail | 104.01 ms | 23.14 ms | 6 |
| App detail | 178.51 ms | 20.90 ms | 6 |
| Dashboard | 638.18 ms | 31.43 ms | 6 |
| Protected ForwardAuth | 7.03 ms | 10.71 ms | 20 |

The role lookup counts fall from 31 to 1 on this user-detail fixture and from 103 to 1 on app detail. Warm dashboard requests reuse their activity snapshot instead of repeating 14 aggregations. The gateway tradeoff is real: an isolated warm protected request moves from one session read to app + session + user + role reads, adding 3.68 ms to the median in this local setup. Database RTT elsewhere can amplify that cost; unsafe TTL reuse is not presented as a fix.

The index probe alternates baseline/indexed runs five times over 5,000 historical rows with 50 date-window matches. The baseline explains a 5,000-document scan; `day_1` examines 50 keys and 50 documents. After 200 fresh per-row usage upserts, its additional index occupies 40,960 bytes in this fixture. Median time for 200 upserts is 170.59 ms without the index and 171.84 ms with it; median index build is 22.53 ms. These small local samples are not a statistical estimate of production write overhead. The structural cost is one additional secondary-index entry per new usage row, and existing installations must budget for the initial index build.

SQLite execution-budget coverage additionally inserts 500 tied timestamps, verifies exactly three document hydrations for a three-row recent list, and requires an indexed plan with no temporary ordering B-tree. The direction-aware index migration removes its obsolete managed index without dropping a stronger unique constraint. Scalar/composite ObjectId grouping is checked by actual BSON type across direct and worker-backed adapters, not by stringification.

## Rollout and rollback considerations

- Back up the database and follow normal review/deployment procedures; this PR does not activate itself.
- Startup adds indexes and the `import_jobs` collection/table. MongoDB index build cost depends on actual collection size; schedule the first rollout accordingly.
- SQLite moves database ownership to a worker but keeps the existing document table format. Worker protocol files must be included alongside compiled store files; the standard Docker build copies `dist` recursively.
- Allow more than the total 30-second shutdown budget before sending SIGKILL. Both supplied import-owning Compose services use `stop_grace_period: 40s`; configure at least that grace for standalone containers or a deployment platform. Shutdown fences polling/request admission, drains the active chunk, pauses before the next chunk, closes listeners and then closes storage. Budget exhaustion exits nonzero as a crash-recovery case, without closing storage under a live writer.
- Stop admitting imports and settle or explicitly reconcile active jobs before rolling back to a revision without the import worker. Old versions will not process queued jobs; never treat an uncertain chunk as safe to replay.
- Use Node 22 or a newer supported LTS runtime after this update. The patched driver requires MongoDB server 4.4 or newer; verify the actual deployed server version before rollout. Real MongoDB integration was exercised against server 7, not every supported server release. Driver rollback would reintroduce the security advisories and requires a separate security decision.
