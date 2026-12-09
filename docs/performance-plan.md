# Systemic Performance Implementation Plan

> **For Hermes:** Use subagent-driven-development to implement and independently review these slices.

**Goal:** Address all 16 findings in `docs/performance-audit.md` within one optimization PR, preserving authorization, revocation, data semantics and non-JavaScript form behavior.

**Architecture:** Reuse pure policy evaluation with batched request contexts; introduce bounded, single-flight cache and analytics snapshots; push supported SQLite operations into indexed SQL. Bound external work and retain progressive enhancement rather than introducing a SPA or new infrastructure dependency.

**Tech stack:** TypeScript, Express/EJS, Vitest/Supertest, MongoDB, better-sqlite3, OIDC/Logto. Prefer no new dependencies.

## Authorization and publication

Implementation, focused local commits, feature-branch push and one combined ready-for-review upstream PR are authorized. Merge, production changes, deployments and browser launches are not. Repository working trees unrelated to this branch must remain untouched. Public documentation omits downstream identity, deployment metadata, private inventory and credentials.

## Baseline

Upstream b740631. Existing suite: 375 tests / 29 files passing; TypeScript build passing on Node 22. Existing npm install reports one critical advisory; inspect it without blindly upgrading dependencies.

## Ordered slices and file ownership

Each slice follows: add one focused regression -> observe expected failure -> minimal implementation -> targeted pass -> broader checks -> parent review/commit. Commit only named files; never use broad staging while parallel workers are active.

### A. Authorization/gateway/cache (worker A)

Files: `src/decide.ts`, `src/ttl-cache.ts`, new auth-context/cache/invalidation helpers as needed, `src/routes/access.ts`, `src/routes/portal.ts`, `src/routes/gateway.ts`, `src/middleware/auth.ts`, `src/middleware/apiKeyAuth.ts`, `src/sessions.ts`, `src/app.ts`, `src/services/apps.ts`, `src/services/roles.ts`, `src/services/apiKeys.ts`; corresponding dedicated tests. Do not modify admin.ts, usage.ts, llm.ts, config.ts or shared tests owned by worker B.

1. Query-budget regressions for launcher and bounded/deduplicated batch access; replace per-item I/O with pure policy evaluation and batched roles/apps. Preserve duplicate result order and failure gates.
2. Coalesce cache misses and fence stale publication across invalidation. Reclaim expired values and bound cleanup cost. Avoid extending current auth TTLs.
3. Repair secret/user/reference invalidation, narrow broad invalidation where safe, and provide an efficient cross-process invalidation/version contract. If using Mongo change streams, handle standalone Mongo and SQLite without disabling correctness or leaking watch resources; prefer a dependency-free backend-neutral approach after inspecting the store contract.
4. Avoid identity reads for verified public gateway paths; return revoked/missing/expired distinction without a second session lookup. Preserve forced-login tombstones.
5. Skip redundant API-key touch attempts using already-read timestamps and retain DB concurrency predicate.
6. Add targeted functional, concurrency, invalidation and operation-budget tests. Run `CHROMIUM_BIN= npx vitest run <owned-tests>` and `npm run build` once the tree is coherent.

### B. Analytics/admin (worker B)

Files: `src/llm.ts`, `src/usage.ts`, `src/routes/admin.ts`, views except general mutation enhancement in foot.ejs (parent owns foot), relevant locales if required (coordinate), `test/llm.test.ts`, `test/usage.test.ts`, `test/admin-route.test.ts` and new focused tests. Do not modify ttl-cache.ts, decide.ts or services.

1. Regress query budgets and replace admin preview loops using already-loaded docs and decideFrom; app detail bulk-load roles once.
2. Cache timezone formatters/day labels; batch dashboard counts, reuse activity snapshots across initial and LLM builds, and use bounded top-N selection while preserving all-candidate normalization/tie-breaking/deleted-user behavior.
3. Derive app/user/day aggregates once per shared spend pull; avoid per-card raw scans and drop unnecessary raw fields. Bound retained historical windows and release expired entries.
4. Mark capped spend/key datasets incomplete. Never cache truncated data as authoritative totals. Preserve lazy initial HTML and graceful warnings.
5. Add pull-level sibling abort-and-drain, bounded failure backoff and explicit fragment budgets/consumer-close suppression without cancelling another viewer's shared pull. Keep total-body deadlines and test concurrency contracts.
6. Cover these behaviors with targeted tests and build. Document any backend-contract limitation honestly rather than guessing unsupported provider endpoints.

### C. SQLite/query plans (parent)

Files: `src/store/sqlite.ts`, `src/store/mongoql.ts` if required, `src/store/types.ts` only if necessary, `src/db.ts`, new SQLite performance tests.

1. Add failing hydration/query-plan and semantic tests for recent limited reads, findOne, safe filters and projections; retain fallback correctness for unsupported shapes.
2. Compile parameterized SQL filters and ordering; push limit/projection only when filtering/sorting is fully represented. Escape identifiers/JSON paths from validated field grammar. Preserve ID/Date types and Mongo null/array semantics.
3. Push supported match/group/sort/limit aggregation into SQL, retaining bounded fallback. Reuse statements where beneficial.
4. Index expiry explicitly and sweep bounded batches; minimize busy waits and move genuinely heavy SQLite work off the web event loop where necessary, with owned-worker shutdown and parity tests.
5. Add day-leading usage index with query-plan evidence and documented write-cost tradeoff.

### D. Services/external workflows/mutation UX (parent; admin integration after B)

Files: `src/idp/logto.ts`, `src/services/users.ts`, `src/services/app-groups.ts`, `src/rules.ts`, `src/api/registry.ts`, `src/flash.ts`, `views/partials/foot.ejs`, focused tests; admin routes only after worker B handoff.

1. Regress and implement coalesced OIDC/token refresh and explicit bounded management transport/body deadlines; no blind retry of non-idempotent provisioning.
2. Bound API roster size, batch existing-email lookup, compile allow-rule sets and maintain per-row semantics; add bounded concurrency and resumable job/progress where compatible. Keep security-critical suspension ordering.
3. Reorder only changed group positions with bounded/bulk writes. Preserve duplicate/full-key validation and audit semantics.
4. Enhance eligible forms with explicit pending/saved/error responses and targeted updates, preserving redirects without JavaScript. Avoid unsafe optimistic authorization state and duplicate submissions.

### E. Integration/review/publication (parent)

1. Reconcile all 16 findings against actual implementation in a checked-in coverage matrix, including honest boundaries for external APIs/infrastructure and browser QA.
2. Run full Vitest, typecheck/build, SQLite real integration and deterministic operation-count/concurrency tests. Use bounded synthetic benchmark evidence rather than host timing thresholds for CI.
3. Independent spec review followed by quality/security review; fix all material findings and rerun final integrated checks.
4. Fetch latest upstream; integrate advancement safely, verify no secrets/private references, commit focused slices, push only optimization branch and open one combined PR.
5. Verify ready-for-review PR and exact head, CI and current-head Codex review. Start five-minute active fix/review follow-through; no merge/deploy.
6. On completed handoff, clean task-generated dependencies/build outputs/test resources while preserving source/reports and any environment needed by active review. Record retained resources explicitly.
