"""Run offline count-aware experiments without overwriting four-strategy results."""
import argparse
import gc
import json
import platform
import statistics
import time
from pathlib import Path
import benchmark as b

SPECS = [('uniform', 90000), ('skewed', 49900), ('empty', 0), ('small', 37),
         ('exact', 10000), ('ties', 12001), ('missing_identity', 15000)]
STRATEGIES = {'count_aware_forward': b.count_aware_forward,
              'count_aware_sliding': b.count_aware_sliding}

PROOF = '''Conditional completeness proof (immutable finite stream, ascending timestamp order,
stable tie order across requests/windows, unique IDs): page 1 describes the entire
current inclusive window. An uncapped count is exact, so ceil(N/1000) pages suffice
(including zero rows); no empty probe is required. A capped count proves N>=10001,
so pages 2..11 can be requested in independent batches of at most three without
speculative empty requests. A short page 11 proves EOF; a full one does not.
After a full page 11 the ascending prefix ends at timestamp t. Every unread row
has timestamp >=t, hence >=floor_to_second(t). Rebasing to that inclusive floor
cannot exclude an unread row, including microseconds. Previously accepted rows
at or above that floor are necessarily in t's whole-second cohort; only their
explicit IDs with identical complete row values may replay once in this window.
All other duplicates fail rather than silently deduplicate. As a performance
heuristic, skip rebasing when the consumed anchor cohort has >=1000 rows, even
if the timestamp advances. This threshold is not an EOF/completeness test and
may sacrifice possible future parallelism. If the floor cannot strictly advance
OR that threshold is met, retain this window and increase page numbers until
short/empty. An unsplittable cohort therefore incurs no re-read, and cannot
trigger repeated rebases at the same lower bound. Strictly advancing bounds traverse
a finite number of seconds in the requested horizon; forward fallback is finite.
A hard all-request budget further bounds work, but exhaustion means failure, not
completeness. No completeness decision uses capped total_pages as an upper bound.
This proof is NOT a consistency guarantee for mutable/unstable pagination. Ties
may reorder under timestamp-only sorting; duplicate detection catches some, not
all, missing-row anomalies. Sliding adds overlapping/rebased snapshots and can
expose greater consistency risks than fixed-window forward pagination.'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repeats', type=int, default=3)
    parser.add_argument('--provider-source', type=Path, required=True)
    parser.add_argument('--output-dir', type=Path, required=True)
    args = parser.parse_args()
    assert args.repeats > 0
    results, budget_results = [], []
    for kind, count in SPECS:
        rows = b.fixture(kind, count)
        expected = {r['request_id']: r for _, r in rows}
        oracle = b.direct_oracle(rows)
        runs = {name: [] for name in STRATEGIES}
        names = list(STRATEGIES)
        for repeat in range(args.repeats):
            for name in names[repeat % 2:] + names[:repeat % 2]:
                p = b.CountAwareProvider(rows, budget=200)
                gc.collect()
                start = time.perf_counter_ns()
                got = STRATEGIES[name](p)
                aggregates = b.daily_totals(got)
                elapsed = (time.perf_counter_ns() - start) / 1e6
                assert len(got) == count
                assert {r['request_id']: r for r in got} == expected
                assert aggregates == oracle
                runs[name].append(dict(calls=p.calls, response_bytes=p.bytes,
                    local_ms=elapsed, returned_rows=p.returned, max_page=p.max_page,
                    capped_calls=p.capped_calls, rebases=p.rebases, fallbacks=p.fallbacks,
                    overlap_rows=p.overlap_rows, logical_rounds=len(p.batch_widths),
                    three_wide_batches=p.batch_widths.count(3),
                    three_wide_all_novel_batches=sum(w == n == 3 for w, n in zip(p.batch_widths, p.batch_novel_pages)),
                    batch_widths=p.batch_widths, novel_page_widths=p.batch_novel_pages,
                    oracle_equal=True))
        for name, samples in runs.items():
            deterministic = {k: v for k, v in samples[0].items() if k != 'local_ms'}
            assert all({k: v for k, v in sample.items() if k != 'local_ms'} == deterministic for sample in samples)
            results.append(dict(fixture=kind, rows=count, strategy=name, **deterministic,
                local_ms_median=round(statistics.median(s['local_ms'] for s in samples), 3),
                local_ms_min=round(min(s['local_ms'] for s in samples), 3),
                local_ms_max=round(max(s['local_ms'] for s in samples), 3), runs=samples))
            p = b.CountAwareProvider(rows, budget=50)
            try:
                got = STRATEGIES[name](p)
                assert len(got) == count and {r['request_id']: r for r in got} == expected
                assert b.daily_totals(got) == oracle
                status = 'complete_oracle_verified'
            except b.BudgetExceeded:
                status = 'budget_exhausted_incomplete'
            budget_results.append(dict(fixture=kind, strategy=name, budget=50,
                                       calls=p.calls, response_bytes=p.bytes, status=status))
    report = dict(label='SYNTHETIC LOCAL ONLY: no network, SQL execution or production edits',
        repeats=args.repeats, python=platform.python_version(), benchmark_budget=200,
        source=b.source_contract(args.provider_source), results=results, budget_50=budget_results,
        proof_and_assumptions=PROOF,
        timing_scope='strategy + local emulator + JSON encode/decode + validation/dedup + scheduling/novelty instrumentation + daily aggregation; fixture/index creation and oracle comparison excluded',
        concurrency_scope='Logical dependency-free batches only; emulator calls execute sequentially. Round counts are NOT measured parallel latency.',
        byte_scope='Actual serialized compact UTF8 JSON bodies, no HTTP/TLS/compression')
    root = args.output_dir
    root.mkdir(parents=True, exist_ok=True)
    (root / 'sliding-results.json').write_text(json.dumps(report, indent=2) + '\n')
    lines = ['# Count-aware sliding experiment — synthetic local only', '',
        'No network or production edits. Three repetitions. Batches are logically schedulable 3-wide, not actual concurrent API/SQL measurements. Local time includes emulator JSON serialization and validation; it is not gateway latency.', '',
        '| Fixture | Strategy | Calls | JSON bytes | Local median ms | Max page | Logical rounds | 3-wide / all-novel | Overlap rows | Oracle |',
        '|---|---|---:|---:|---:|---:|---:|---:|---:|---|']
    for r in results:
        lines.append(f"| {r['fixture']} | {r['strategy']} | {r['calls']} | {r['response_bytes']} | {r['local_ms_median']} | {r['max_page']} | {r['logical_rounds']} | {r['three_wide_batches']} / {r['three_wide_all_novel_batches']} | {r['overlap_rows']} | PASS |")
    lines += ['', '## Sliding minus count-aware forward', '',
              '| Fixture | Extra calls | Extra bytes | Extra local median ms | Logical rounds saved |',
              '|---|---:|---:|---:|---:|']
    for kind, _ in SPECS:
        f, s = [r for r in results if r['fixture'] == kind]
        lines.append(f"| {kind} | {s['calls'] - f['calls']} | {s['response_bytes'] - f['response_bytes']} | {s['local_ms_median'] - f['local_ms_median']:.3f} | {f['logical_rounds'] - s['logical_rounds']} |")
    lines += ['', '## 50-request hard budget', '', '| Fixture | Strategy | Calls | Status |', '|---|---|---:|---|']
    for r in budget_results:
        lines.append(f"| {r['fixture']} | {r['strategy']} | {r['calls']} | {r['status']} |")
    lines += ['', '## Interpretation', '',
        'Sliding renews cap-derived lower bounds after a full page 11 and therefore maintains more useful 3-wide batches while avoiding deep OFFSET. On dispersed fixtures this adds little or no request overhead. This is not universal: dense subsecond anchors below the heuristic threshold can replay up to 999 consumed rows per rebase and add calls/bytes. The >=1000 consumed-overlap heuristic avoids the former 11-page re-read on the 12,001-row tie fixture: both strategies now use 13 calls, zero replay. Tests cover 999 versus 1000 rows in an anchor second, including microsecond timestamps: on a 12,501-row probe the 999-row anchor costs sliding 14 calls versus forward 13, while the 1000-row anchor triggers fallback and both use 13. This threshold is a performance heuristic, not a completeness rule. Count-aware forward avoids overlap and exactly 10,000 rows take 10 calls, not an unnecessary empty probe.', '',
        'Neither strategy is a production consistency solution: these fixtures are immutable and stably ordered. Sliding adds snapshot boundaries; a real timestamp-only tie order may omit or duplicate rows. Changed overlap rows and duplicates outside the explicit anchor cohort fail; undetected omissions remain possible. No production adaptation decision is made by this experiment.', '',
        '## Conditional proof and bounded no-progress rule', '', PROOF, '',
        'Exact full-row maps, lengths, and independent per-day identity aggregates were verified for all seven fixtures and both strategies in every repetition. The JSON records individual runs, batch/novelty widths, budgets, and pinned source metadata. Earlier results.json/csv/md are untouched.']
    (root / 'sliding-results.md').write_text('\n'.join(lines) + '\n')
    print('\n'.join(lines))


if __name__ == '__main__':
    main()
