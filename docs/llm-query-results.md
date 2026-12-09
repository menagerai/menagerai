# Complete LiteLLM history with bounded calls

## Objective and verified provider contract

Minimize **total management API calls for a complete logical pull**, while retaining exact application/request-user/end-user attribution and IANA-timezone daily buckets. A fast first page or an HTTP 200 is not sufficient.

The inspected LiteLLM v1.112.3 source is commit `33a09e37dae57e9d8e4ef9e709a4cfb31c41d333`, specifically `litellm/proxy/spend_tracking/spend_management_endpoints.py` (SHA256 `14465bde021c82f5847165af20ad1622041bf85e263fba1c6366b2c1b9b2d8cf`). Its count query stops at 10,001 matches and reports `total=10000,total_is_capped=true` above 10,000. **The separate row query does not cap OFFSET at 10,000.** Spend pages allow at most 1,000 rows; key-list pages allow at most 100 keys.

The old client rejected every capped count and retained at most 10,000 raw rows. The candidate reader instead distinguishes a bounded count from an actual end-of-data condition.

## Local comparisons

Seven deterministic, synthetic 150-day fixtures total 176,938 rows: uniform traffic, a large daily spike, empty/small/exact-cap histories, identical timestamps and missing identities. Every stable-order strategy run checked exact request IDs and daily identity/spend/token totals against an independent oracle. Three repetitions per strategy were run locally. No production dataset, provider instance, database or network timings were used for this strategy comparison.

Representative skewed fixture: **49,900 rows**, with **35,099 on one day**:

| Strategy | HTTP-call equivalents | Serialized JSON bytes | Median local execution ms |
|---|---:|---:|---:|
| Daily windows | 185 | 37,978,171 | 925.251 |
| Weekly windows | 57 | 37,934,870 | 883.998 |
| Adaptive bisection | 68 | 46,286,188 | 1,076.175 |
| Forward until short/empty page | 50 | 37,929,088 | 908.745 |

The raw-call lower bound is the number of 1,000-row pages. Fixed windows pay for empty windows; bisection also pays for discarded parent probes and repeated boundary rows. Its smaller queries do not automatically reduce overall work. These local CPU timings do not predict database or network latency.

### Why daily aggregates are not a drop-in optimization

Daily aggregate/export APIs can use fewer HTTP calls, but their stored date has already lost the request timestamp. Their `timezone` parameter does not rebucket historical records at arbitrary local midnight. They also have different identity, token and eventual-write semantics; top-key breakdowns can truncate while metadata still says `has_more=false`. A one-call UTC export is therefore not an exact replacement for the existing Shanghai/IANA-timezone heatmaps. This conclusion is source/contract analysis, not a live parity benchmark.

### Additional count-aware and sliding-window trials

Two more local candidates were tested across the same seven fixtures, three repetitions each. Count-aware forward avoids the extra empty probe for an exact count. Count-aware sliding rebases an inclusive timestamp bound after a guaranteed prefix, renewing three-wide batches and avoiding deep offsets. Both matched the stable-fixture oracles.

For 49,900 rows both needed **50 calls**. Sliding had **23 logical dependency rounds versus 44**, but these are schedulability counts, not measured concurrent database/network latency. It transferred 3,019 additional JSON bytes and took 1,076.737 ms versus 985.087 ms in the repository-script rerun. A dense 999-row subsecond anchor caused sliding to use **14 calls versus 13**; a 1,000-row overlap heuristic avoided that particular replay but did not establish a universal minimum-call guarantee.

The initial candidate was count-aware forward because it avoids replay and minimizes calls. After comparing end-to-end request dependency depth, **count-aware sliding was selected**: its renewed parallel prefixes reduce the 49,900-row fixture from 44 to 23 dependency rounds at the same 50 spend calls. Occasional extra boundary data is acceptable, but only explicit identical replay rows may be dropped. This is a deliberate throughput/call-count tradeoff, not a claim that sliding universally minimizes calls. Neither strategy can certify a 90,000-row history within a 50-call budget. No production database speedup is inferred from the emulator.

## Candidate implementation

`src/llm-pagination.ts` retains the forward reference reader and adds the selected sliding traversal. The adapter uses `readSlidingSpendPages`:

- Request the maximum supported 1,000 rows per call, never exceed the configured spend-call budget.
- With an exact count, fetch only the declared necessary pages; exactly 10,000 records need **10 calls**, not an unnecessary empty eleventh call.
- With a capped count, use `total + 1` as a lower bound, not as the complete total. Fetch proven-necessary pages in batches of at most three. After a full prefix, advance the inclusive lower bound to the final row's UTC whole second and reset page offsets/metadata, renewing useful parallel work. Keep the original upper cutoff and absolute deadline for every window.
- Format rebased lower bounds as the provider's space-separated UTC seconds on the wire. The generic reader's ISO anchors must not be sent directly as unsupported `T`/`Z` query parameters; strict wire-format and loopback regressions cover this boundary.
- Drop only explicitly expected boundary IDs whose complete contents match the prior observation. Unexpected duplicates, changed charges/metadata, missing expected replay and invalid timestamp progression fail; ordinary distinct requests at the same timestamp are never discarded.
- If the lower bound cannot advance, or the consumed anchor cohort contains at least 1,000 rows, retain the current query and continue offsets until short/empty EOF. This heuristic avoids dense-cohort replay and rebasing loops; it is not a completeness inference.
- Keep at most three raw response pages internally and fold them in deterministic order into shared daily indexes. Retain request-ID strings for consistency detection, not the full raw history.
- Freeze an inclusive, whole-second UTC cutoff at pull start and traverse `startTime` ascending. This prevents ordinary newer requests from shifting old offsets. It does not create a database snapshot or stop late backfills/deletions.
- Reject unexpected duplicate request IDs, inconsistent metadata within a window, malformed/oversized/short required pages, exhausted budgets and request failures. Abort and drain all started siblings; never cache partially folded totals as success.
- Abort and explicitly cancel unfinished non-2xx HTTP bodies before detaching parent cancellation. A real streaming-500 regression verifies the failed pull releases its underlying socket.
- Preserve the existing complete-snapshot cache, alias map, shared app/user pulls, IANA day bucketing and bounded negative-cache backoff.
- Accept exact-count envelopes from pre-cap-flag releases (verified against v1.80.0-stable.1) when the optional flag is absent; reject malformed supplied flags rather than coercing them. Current capped responses still require valid count metadata and complete traversal.

Default spend-call budget remains **50**, with the existing **60-second shared deadline**. All requests across all rebased windows, including replay, count against that same budget. Alias enumeration has its own existing bounds and contributes additional API calls. Neither default was silently raised. Usable unique-row capacity is data-dependent because overlap consumes request capacity; do not infer that every history below 50,000 unique rows must fit. A full capped final page still needs EOF proof. Insufficient budgets explicitly fail rather than silently truncating.

## Compiled adapter check

`node scripts/llm-query-acceptance.cjs` exercises the built adapter through a real loopback HTTP server with a different, clearly synthetic 49,900-row fixture. The initial run completed in **534 ms locally**, transferred **8,314,099 response bytes**, and used **50 spend requests + 1 alias request**. App totals, end-user totals and Shanghai-day cells exactly matched the oracle. A subsequent daily lookup reused the snapshot with **zero additional calls**. Payload shape differs from the strategy fixture, so its byte/timing values are not interchangeable.

The forward baseline verification passed **708 TypeScript tests in 62 files**, **12 Python benchmark tests**, the build, no-emit typecheck and compiled loopback acceptance; its final acceptance rerun took **541 ms locally**. The selected sliding implementation passed **782 TypeScript tests in 63 files**, build and no-emit typecheck. New regressions cover rebasing, unchanged cutoff, cross-window budgets, conflicting overlap and the actual provider query-date syntax. Independent read-only review of the selected sliding implementation returned **PASS with no blockers**; its separate focused run passed **223 tests across four files**. That verdict assumes the documented stable-history/order contract, not provider snapshot isolation.

The updated compiled acceptance server honors each inclusive lower bound and refreshes exact/capped metadata. Sliding completed with **50 spend + 1 alias calls**, **5 windows**, **maximum page 11**, and **49,904 returned rows**; precisely **4 unchanged boundary repeats** were discarded. All identity/day totals matched, and warm lookup made zero extra calls. Retained client state is ID sets plus two bounded boundary maps, each below 1,000 ID/hash pairs, rather than full historical rows.

With an explicitly simulated **200 ms endpoint response delay**, the same real local HTTP harness measured:

| Compiled strategy | Complete pull ms | Spend calls | Alias calls | Peak spend concurrency | Rebased windows reaching concurrency 3 |
|---|---:|---:|---:|---:|---:|
| Forward | 10,183 | 50 | 1 | 3 | 0 |
| Sliding | 6,031 | 50 | 1 | 3 | 4 |

This confirms useful parallelism renews after rebasing, not merely during the first prefix. The zero-delay sliding check took 1,819 ms with the updated filtering fixture; its handlers respond synchronously, so server-observed overlap is not a concurrency proof. These are controlled local measurements, not production speed predictions or live PostgreSQL timings. Raw outputs are retained in `docs/llm-query-http-acceptance.json`. Emulator results remain in `docs/llm-query-benchmarks.json` and `docs/llm-query-sliding-benchmarks.json`; do not conflate different harnesses or runs.

## Consistency boundary

The inspected raw endpoint sorts by timestamp without a unique tie-break and exposes no multi-request snapshot cursor. A deliberately changing tie order in the emulator caused the naive deduplicating reader to miss 5,994 of 12,001 rows. The production candidate rejects unexpected repeated IDs; the only permitted replay is an explicitly tracked identical boundary row from sliding the inclusive lower bound. This is not blanket deduplication or permission to silently accept arbitrary missing rows.

This detects important inconsistencies but cannot prove transactional completeness against every concurrent insert/delete/backfill pattern. That stronger guarantee requires provider-side stable total ordering and snapshot/cursor support. The reader promises explicit budget/error handling and validated traversal under the provider's stable-history contract, not an invented snapshot guarantee.

## Reproduce without live services

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts/llm-strategies -p 'test_*.py' -v
PYTHONDONTWRITEBYTECODE=1 python3 scripts/llm-strategies/benchmark.py \
  --provider-source /path/to/pinned/spend_management_endpoints.py \
  --output-dir /path/to/synthetic-results --repeats 3
PYTHONDONTWRITEBYTECODE=1 python3 scripts/llm-strategies/sliding_benchmark.py \
  --provider-source /path/to/pinned/spend_management_endpoints.py \
  --output-dir /path/to/synthetic-results --repeats 3
npm run build
node scripts/llm-query-acceptance.cjs
node scripts/llm-query-acceptance.cjs --strategy=forward --delay-ms=200
node scripts/llm-query-acceptance.cjs --strategy=sliding --delay-ms=200
```

The benchmark validates the pinned provider source checksum; obtain that file from the named public LiteLLM commit. Its local provider is an explicitly labeled emulator, not a gateway fixture masquerading as a real server. The compiled acceptance runner uses only its own loopback server, not any configured production gateway. No browser is needed.

Publication, a possible 0.4.1 release, downstream sync and live verification are separate rollout steps after the local candidate is selected and reviewed.
