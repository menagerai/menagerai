# Systemic performance implementation and verification

This change starts from [the source audit](performance-audit.md) and [the approved implementation plan](performance-plan.md). It is an incremental optimization of the existing server-rendered application, not a SPA rewrite or a deployment change.

## Coverage of the 16 findings

| # | Implemented response | Primary regression evidence |
|---|---|---|
| 1 | Launcher and admin authorization previews evaluate supplied apps and one roles snapshot instead of doing per-row policy I/O. | `authorization-performance`, `admin-route` |
| 2 | Access batches validate a 200-item limit, deduplicate DB inputs, and preserve result order and duplicate outputs. | `authorization-performance` |
| 3 | Spend is normalized once into identity/day indexes; app aliases are cached and covering windows reused. Completed snapshots are bounded, not 64 retained copies of raw history. | `llm`, `analytics-snapshot` |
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
- **Saves are progressively enhanced, not universally intercepted.** Profile/role assignments, app/group saves and ordering are admitted explicitly. Destructive actions, secret rotation and logout retain native navigation. The mutation client never automatically replays a timed-out POST.
- **Durable imports do not promise exactly-once external side effects.** Jobs checkpoint 25-row chunks and persist actor-scoped idempotency, progress, leases and states. A crash during an uncertain chunk requires review rather than blindly replaying provisioning calls. Paused jobs require explicit resume. The existing synchronous API/native form route remains supported.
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

The compiled-runtime acceptance script runs real loopback HTTP against the built modules using synthetic identities/data. It checks launcher/admin rendering, no-redirect profile saving and persisted readback, asynchronous CSV import to completion, immediate grant revocation, and anonymous public-path access. With MongoDB it additionally loads 5,000 synthetic history rows and verifies `day_1` is used by a real global date-range aggregate explain plan. It refuses remote MongoDB hosts, uses a uniquely named test database, and always uses in-memory SQLite. GitHub CI runs the script for both stores after building.

The production Docker image was built and the same script exercised under Node 20 with SQLite (external networking disabled) and an isolated MongoDB 7 container/network. These are synthetic runtime checks; the acceptance script is mounted read-only for image QA rather than added as a production route.

## Authorized MongoDB driver security update

A separate dependency audit found the existing MongoDB driver 6.21.0 affected by `GHSA-qmhq-mh7j-xr7c` (SRV target validation) and `GHSA-77w5-j825-v4qm` (experimental timeout reply isolation). After explicit approval, this combined PR upgrades to MongoDB driver 7.10.0 and declares Node >=20.19.0, matching the driver/BSON requirement. Docker/CI use supported Node 20 builds. No permissive SRV validator or experimental `timeoutMS` is introduced.

`mongodb-security` exercises the driver's actual DNS seed parser offline: the crafted redirect target resolves on the old driver and is rejected on the patched driver, while a valid seed remains accepted. This is a dependency-boundary regression; real-store HTTP acceptance covers application compatibility separately.

## Rollout and rollback considerations

- Back up the database and follow normal review/deployment procedures; this PR does not activate itself.
- Startup adds indexes and the `import_jobs` collection/table. MongoDB index build cost depends on actual collection size; schedule the first rollout accordingly.
- SQLite moves database ownership to a worker but keeps the existing document table format. Worker protocol files must be included alongside compiled store files; the standard Docker build copies `dist` recursively.
- Stop admitting imports and settle or explicitly reconcile active jobs before rolling back to a revision without the import worker. Old versions will not process queued jobs; never treat an uncertain chunk as safe to replay.
- Do not lower the Node runtime below 20.19.0 after the MongoDB/BSON upgrade. Driver rollback would reintroduce the security advisories and requires a separate security decision.
