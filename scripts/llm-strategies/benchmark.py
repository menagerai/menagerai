"""Synthetic LOCAL benchmark; never a gateway, database, or network measurement."""
import bisect
import json
from datetime import datetime, timedelta, timezone

SECOND = 1_000_000
DAY = 86400 * SECOND
END = 150 * DAY
CAP = 10000
SIZE = 1000
EPOCH = datetime(2026, 1, 1, tzinfo=timezone.utc)


def fixture(kind, count):
    rows = []
    for i in range(count):
        if kind == 'ties':
            t = 70 * DAY + 43200 * SECOND
        elif kind == 'skewed':
            t = (73 * DAY + i * DAY // 35000) if i < 35000 else ((i - 35000) * END // (count - 35000))
        else:
            t = i * END // max(count, 1)
        dt = EPOCH + timedelta(microseconds=t)
        row = dict(request_id=f'{kind}-{i:06}', call_type='completion',
                   api_key=None if i % 19 == 0 else f'synthetic-key-{i % 13}',
                   spend=(i % 17 + 1) / 1024, total_tokens=150 + i % 101,
                   prompt_tokens=100, completion_tokens=50 + i % 101,
                   startTime=dt.isoformat(), endTime=(dt + timedelta(seconds=1)).isoformat(),
                   completionStartTime=None, model='synthetic-model', model_id='synthetic-id',
                   model_group='synthetic-group', custom_llm_provider='synthetic', api_base=None,
                   user=None if i % 7 == 0 else ('' if i % 11 == 0 else f'user-{i % 9}'),
                   metadata={'synthetic': True}, cache_hit='False', cache_key=None,
                   request_tags=['benchmark'], team_id=None if i % 5 == 0 else f'team-{i % 3}',
                   organization_id=None, end_user=None if i % 3 == 0 else f'end-{i % 5}',
                   requester_ip_address=None, session_id=None, status='success',
                   mcp_namespaced_tool_name=None, agent_id=None, litellm_call_id=f'call-{i}',
                   request_duration_ms=1000)
        rows.append((t, row))
    return rows


class Provider:
    """Pinned-contract emulator, not imported LiteLLM or SQL execution.

    Inclusive timestamps, startTime ascending only; stable Python input order
    is ONE allowed tie outcome, not a guarantee of the upstream SQL.
    """
    def __init__(self, rows):
        ordered = sorted(rows, key=lambda item: item[0])
        self.times = [t for t, _ in ordered]
        self.rows = [r for _, r in ordered]
        self.calls = self.bytes = self.returned = self.capped_calls = 0
        self.max_page = 0

    def query(self, lo, hi, page=1, page_size=SIZE):
        assert 1 <= page_size <= 1000 and page >= 1
        assert lo % SECOND == hi % SECOND == 0
        a = bisect.bisect_left(self.times, lo)
        z = bisect.bisect_right(self.times, hi)
        raw_total = min(z - a, CAP + 1)
        capped = raw_total > CAP
        total = CAP if capped else raw_total
        skip = (page - 1) * page_size
        data = self.rows[min(a + skip, z):min(a + skip + page_size, z)]
        response = dict(data=data, total=total, page=page, page_size=page_size,
                        total_pages=(total + page_size - 1) // page_size,
                        total_is_capped=capped)
        wire = json.dumps(response, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
        self.calls += 1
        self.bytes += len(wire)
        self.returned += len(data)
        self.capped_calls += capped
        self.max_page = max(self.max_page, page)
        return json.loads(wire)


def short_pages(provider, lo, hi, first=None):
    """Do not trust capped total_pages; terminate only on short/empty page."""
    page = 1
    while True:
        response = first if page == 1 and first is not None else provider.query(lo, hi, page)
        yield from response['data']
        if len(response['data']) < SIZE:
            return
        page += 1


def unique(rows):
    return list({r['request_id']: r for r in rows}.values())


def fixed(provider, days=1):
    out = []
    for lo in range(0, END, days * DAY):
        hi = min(END, lo + days * DAY)
        first = provider.query(lo, hi)
        # A dense fixed slice must still page beyond the count cap.
        if first['total_is_capped']:
            out.extend(short_pages(provider, lo, hi, first))
        else:
            out.extend(first['data'])
            for page in range(2, first['total_pages'] + 1):
                out.extend(provider.query(lo, hi, page)['data'])
    return unique(out)


def adaptive(provider):
    out = []
    def visit(lo, hi):
        first = provider.query(lo, hi)
        if not first['total_is_capped']:
            out.extend(first['data'])
            for page in range(2, first['total_pages'] + 1):
                out.extend(provider.query(lo, hi, page)['data'])
            return
        mid = ((lo + hi) // (2 * SECOND)) * SECOND
        if mid <= lo or mid >= hi:
            # More than 10k at one timestamp cannot be separated by date.
            out.extend(short_pages(provider, lo, hi, first))
            return
        # Inclusive provider endpoints: overlap boundaries and deduplicate IDs.
        # This covers fractional seconds, unlike subtracting a whole second.
        visit(lo, mid)
        visit(mid, hi)
    visit(0, END)
    return unique(out)


def forward(provider):
    return unique(short_pages(provider, 0, END))


class BudgetExceeded(RuntimeError):
    pass


class UnstablePagination(RuntimeError):
    pass


class CountAwareProvider(Provider):
    """Request-budget guard and logical 3-wide schedule, NOT timed concurrency."""
    def __init__(self, rows, budget=200):
        super().__init__(rows)
        self.budget = budget
        self.batch_widths = []
        self.batch_useful = []
        self.batch_novel_pages = []
        self.observed_ids = set()
        self.rebases = 0
        self.fallbacks = 0
        self.overlap_rows = 0

    def query(self, lo, hi, page=1, page_size=SIZE):
        if self.calls >= self.budget:
            raise BudgetExceeded(f'all-request budget {self.budget} exhausted')
        return super().query(lo, hi, page, page_size)

    def batch(self, lo, pages):
        # Execute locally in order; pages in a batch have no data dependency.
        # No threads/artificial latency: widths describe schedulability only.
        responses = [self.query(lo, END, page) for page in pages]
        self.batch_widths.append(len(pages))
        self.batch_useful.append(sum(bool(r['data']) for r in responses))
        novel_pages = 0
        for response in responses:
            ids = {row['request_id'] for row in response['data']}
            novel_pages += bool(ids - self.observed_ids)
            self.observed_ids.update(ids)
        self.batch_novel_pages.append(novel_pages)
        return responses


def _count_aware(provider, sliding):
    out, seen = [], {}
    lo = 0
    overlap = {}

    def accept(response):
        for row in response['data']:
            key = row['request_id']
            if key in seen:
                if key not in overlap or overlap[key] != row or seen[key] != row:
                    raise UnstablePagination('duplicate outside explicit identical anchor overlap')
                del overlap[key]  # One allowed replay, never blanket ID dedup.
                provider.overlap_rows += 1
            else:
                seen[key] = row
                out.append(row)

    while True:
        first = provider.batch(lo, [1])[0]
        accept(first)
        exact = not first['total_is_capped']
        # Cap means N >= CAP+1, not N == CAP. Page 11 is guaranteed nonempty.
        last = first
        limit = first['total_pages'] if exact else CAP // SIZE + 1
        for start in range(2, limit + 1, 3):
            responses = provider.batch(lo, list(range(start, min(start + 3, limit + 1))))
            for response in responses:
                accept(response)
            last = responses[-1]
        if exact or len(last['data']) < SIZE:
            return out
        if sliding:
            timestamp = datetime.fromisoformat(last['data'][-1]['startTime'])
            delta = timestamp - EPOCH
            anchor = (delta.days * 86400 + delta.seconds) * SECOND
            candidate_overlap = {key: row for key, row in seen.items()
                                 if datetime.fromisoformat(row['startTime']).replace(microsecond=0)
                                 == timestamp.replace(microsecond=0)}
            # Performance heuristic, not a completeness inference: avoid paying
            # >= one full page of known replay. Falling back retains all rows.
            if anchor > lo and len(candidate_overlap) < SIZE:
                lo = anchor
                overlap = candidate_overlap
                provider.rebases += 1
                continue
            provider.fallbacks += 1
        # Cannot advance within a whole-second cohort: preserve current window,
        # continue OFFSET monotonically, and stop only on a short/empty page.
        page = limit + 1
        while True:
            response = provider.batch(lo, [page])[0]
            accept(response)
            if len(response['data']) < SIZE:
                return out
            page += 1


def count_aware_forward(provider):
    return _count_aware(provider, sliding=False)


def count_aware_sliding(provider):
    return _count_aware(provider, sliding=True)


STRATEGIES = {'fixed_1d': fixed, 'fixed_7d': lambda p: fixed(p, 7),
              'adaptive_bisection': adaptive, 'forward_short_page': forward}
IDENTITIES = ('user', 'api_key', 'team_id', 'end_user')


def daily_totals(rows):
    totals = {}
    for r in rows:
        key = (r['startTime'][:10],) + tuple(r.get(k) for k in IDENTITIES)
        v = totals.setdefault(key, [0, 0, 0])
        v[0] += 1
        v[1] += round(r['spend'] * 1024)
        v[2] += r['total_tokens']
    return totals


def direct_oracle(rows):
    # Independent aggregation of source fixtures, no provider/serialization.
    from collections import defaultdict
    counts, spends, tokens = defaultdict(int), defaultdict(int), defaultdict(int)
    for timestamp, row in rows:
        day = (EPOCH + timedelta(microseconds=timestamp)).date().isoformat()
        key = (day, row.get('user'), row.get('api_key'), row.get('team_id'), row.get('end_user'))
        counts[key] += 1
        spends[key] += int(row['spend'] * 1024)
        tokens[key] += row['total_tokens']
    return {k: [n, spends[k], tokens[k]] for k, n in counts.items()}


def unstable_tie_probe():
    rows = fixture('ties', 12001)
    provider = Provider(rows)
    # Every row has identical startTime: any permutation satisfies SQL ORDER BY.
    # Alternate valid physical tie order between calls, without adding an ID sort.
    original = provider.query
    def query(lo, hi, page=1, page_size=SIZE):
        provider.rows = [r for _, r in (rows if page % 2 else reversed(rows))]
        return original(lo, hi, page, page_size)
    provider.query = query
    actual = forward(provider)
    return dict(label='synthetic counterexample, NOT observed gateway behavior',
                calls=provider.calls, source_rows=len(rows), unique_rows=len(actual),
                missing_rows=len(rows) - len(actual),
                oracle_equal=daily_totals(actual) == direct_oracle(rows))


def source_contract(path):
    import hashlib
    from pathlib import Path
    path = Path(path)
    raw = path.read_bytes()
    assert hashlib.sha256(raw).hexdigest() == '14465bde021c82f5847165af20ad1622041bf85e263fba1c6366b2c1b9b2d8cf', 'Expected the pinned v1.112.3 source file'
    text = raw.decode()
    required = ['SPEND_LOGS_PAGINATION_COUNT_CAP: Final = 10000',
                'SPEND_LOGS_PAGINATION_COUNT_CAP + 1',
                'raw_total > SPEND_LOGS_PAGINATION_COUNT_CAP',
                'skip: Final = (page - 1) * page_size',
                'sql_params.extend([page_size, skip])',
                'le=1000', '"gte": start_date_obj.isoformat()',
                '"lte": end_date_obj.isoformat()',
                'ORDER BY {exact_request_id_first}{_order_expr} {_sql_dir}{_nulls_clause}\n']
    for token in required:
        assert token in text, f'Source contract drift: {token}'
    return dict(path='litellm/proxy/spend_tracking/spend_management_endpoints.py', sha256=hashlib.sha256(raw).hexdigest(),
                supplied_tag='v1.112.3, commit 33a09e37dae57e9d8e4ef9e709a4cfb31c41d333',
                evidence_lines='100; 116-126; 2663; 2821-2845; 2955-2956; 2972-2977; 3154-3195; 4935-4942',
                cap=CAP, page_size_max=SIZE, inclusive_bounds=True,
                input_bound_precision='whole seconds', row_offset_cap=False,
                tie_order='startTime only; emulator stable input order is not a provider guarantee')


def main():
    import argparse
    import csv
    import gc
    import platform
    import statistics
    import time
    from collections import Counter
    from pathlib import Path
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repeats', type=int, default=3)
    parser.add_argument('--provider-source', type=Path, required=True)
    parser.add_argument('--output-dir', type=Path, required=True)
    args = parser.parse_args()
    assert args.repeats > 0
    specs = [('uniform', 90000), ('skewed', 49900), ('empty', 0), ('small', 37),
             ('exact', 10000), ('ties', 12001), ('missing_identity', 15000)]
    assert sum(n for _, n in specs) < 400000
    results, fixture_info = [], []
    for kind, n in specs:
        rows = fixture(kind, n)
        oracle = direct_oracle(rows)
        ids = {r['request_id'] for _, r in rows}
        days = Counter(t // DAY for t, _ in rows)
        fixture_info.append(dict(name=kind, rows=n, horizon_days=150,
                                 peak_day_rows=max(days.values(), default=0),
                                 daily_identity_groups=len(oracle),
                                 missing_identity_rows=sum(any(r[k] in (None, '') for k in IDENTITIES) for _, r in rows)))
        by_name = {name: [] for name in STRATEGIES}
        # Rotate execution order per repetition, no sleeps or synthetic latency.
        names = list(STRATEGIES)
        for repeat in range(args.repeats):
            for name in names[repeat % len(names):] + names[:repeat % len(names)]:
                p = Provider(rows)  # Fixture generation/index construction excluded.
                gc.collect()
                started = time.perf_counter_ns()
                got = STRATEGIES[name](p)
                totals = daily_totals(got)
                elapsed_ms = (time.perf_counter_ns() - started) / 1e6
                got_ids = {r['request_id'] for r in got}
                assert got_ids == ids and len(got) == len(rows), (kind, name, 'ID mismatch')
                assert totals == oracle, (kind, name, 'daily identity aggregate mismatch')
                by_name[name].append(dict(calls=p.calls, response_bytes=p.bytes,
                                         local_ms=elapsed_ms, returned_rows=p.returned,
                                         max_page=p.max_page, capped_calls=p.capped_calls,
                                         oracle_equal=True))
                del got, totals, p
        for name, runs in by_name.items():
            for field in ('calls', 'response_bytes', 'returned_rows', 'max_page', 'capped_calls'):
                assert len({r[field] for r in runs}) == 1
            result = dict(fixture=kind, rows=n, strategy=name,
                          calls=runs[0]['calls'], response_bytes=runs[0]['response_bytes'],
                          local_ms_median=round(statistics.median(r['local_ms'] for r in runs), 3),
                          local_ms_min=round(min(r['local_ms'] for r in runs), 3),
                          local_ms_max=round(max(r['local_ms'] for r in runs), 3),
                          returned_rows=runs[0]['returned_rows'], max_page=runs[0]['max_page'],
                          capped_calls=runs[0]['capped_calls'], oracle_equal=True, runs=runs)
            results.append(result)
        del rows, oracle, ids
    report = dict(label='SYNTHETIC LOCAL EMULATOR ONLY; no live provider calls',
                  source=source_contract(args.provider_source), python=platform.python_version(),
                  platform=platform.platform(), repeats=args.repeats,
                  timing_scope='strategy, emulator selection, JSON encode/UTF8/decode, deduplication, daily aggregation; excludes fixture/index creation and oracle verification',
                  byte_scope='actual compact UTF-8 JSON response bodies; no HTTP/TLS/compression',
                  fixtures=fixture_info, results=results,
                  adversarial_tie_probe=unstable_tie_probe())
    root = args.output_dir
    root.mkdir(parents=True, exist_ok=True)
    (root / 'results.json').write_text(json.dumps(report, indent=2) + '\n')
    columns = [k for k in results[0] if k != 'runs']
    with (root / 'results.csv').open('w', newline='') as f:
        writer = csv.DictWriter(f, fieldnames=columns)
        writer.writeheader()
        writer.writerows({k: r[k] for k in columns} for r in results)
    lines = ['# Measured synthetic-local results', '',
             'No network, real gateway, SQL execution, installed packages, or artificial latency. Local wall time is not production latency.', '',
             '| Fixture | Rows | Strategy | Calls | JSON bytes | Local median ms | Oracle |',
             '|---|---:|---|---:|---:|---:|---|']
    for r in results:
        lines.append(f"| {r['fixture']} | {r['rows']} | {r['strategy']} | {r['calls']} | {r['response_bytes']} | {r['local_ms_median']} | PASS |")
    lines += ['', f"Repeats: {args.repeats}. Per-run times, min/max, source SHA256, fixture statistics, and negative tie probe: results.json."]
    (root / 'results.md').write_text('\n'.join(lines) + '\n')
    print('\n'.join(lines))
    print('Adversarial tie-order counterexample:', json.dumps(report['adversarial_tie_probe']))


if __name__ == '__main__':
    main()
