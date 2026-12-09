"""Offline synthetic regression tests; no production imports or network."""
import unittest
import benchmark as b


class SlidingTests(unittest.TestCase):
    def exercise(self, strategy, rows, budget=200):
        p = b.CountAwareProvider(rows, budget=budget)
        got = strategy(p)
        self.assertEqual({r['request_id']: r for r in got}, {r['request_id']: r for _, r in rows})
        self.assertEqual(len(got), len(rows))
        return p

    def test_exact_count_has_no_empty_probe(self):
        for strategy in (b.count_aware_forward, b.count_aware_sliding):
            p = self.exercise(strategy, b.fixture('exact', 10000))
            self.assertEqual(p.calls, 10)
            self.assertEqual(max(p.batch_widths), 3)

    def test_cap_lower_bound_batches_and_short_page(self):
        for n in (10001, 10999):
            p = self.exercise(b.count_aware_sliding, b.fixture('uniform', n))
            self.assertEqual(p.calls, 11)
            self.assertEqual(p.rebases, 0)
            self.assertEqual(p.batch_widths, [1, 3, 3, 3, 1])

    def test_ties_terminate_with_bounded_rebase(self):
        p = self.exercise(b.count_aware_sliding, b.fixture('ties', 12001))
        self.assertEqual(p.calls, 13)
        self.assertEqual(p.rebases, 0)
        self.assertEqual(p.fallbacks, 1)
        self.assertEqual(p.overlap_rows, 0)

    def test_fractional_anchor_and_inclusive_end(self):
        rows = b.fixture('uniform', 23001)
        base = 50 * b.DAY
        # 12k distinct timestamps in ONE second: floor, never ceil or +second.
        times = [base + i * 50 for i in range(12001)]
        times += [base + 2 * b.SECOND + i * b.SECOND for i in range(10999)]
        times += [b.END]
        from datetime import timedelta
        for i, ((_, row), timestamp) in enumerate(zip(rows, times)):
            row['startTime'] = (b.EPOCH + timedelta(microseconds=timestamp)).isoformat()
            rows[i] = (timestamp, row)
        p = self.exercise(b.count_aware_sliding, rows)
        self.assertEqual(p.rebases, 0)
        self.assertEqual(p.fallbacks, 1)
        self.assertLess(p.calls, 50)

    def test_overlap_page_threshold_is_heuristic(self):
        from datetime import timedelta
        for cohort_size in (999, 1000):
            rows = b.fixture('uniform', 12501)
            prefix = 11000 - cohort_size
            anchor = 50 * b.DAY
            times = [i * b.SECOND for i in range(prefix)]
            times += [anchor + i for i in range(cohort_size)]
            times += [anchor + 2 * b.SECOND + i * b.SECOND for i in range(1501)]
            for i, ((_, row), timestamp) in enumerate(zip(rows, times)):
                row['startTime'] = (b.EPOCH + timedelta(microseconds=timestamp)).isoformat()
                rows[i] = (timestamp, row)
            p = self.exercise(b.count_aware_sliding, rows)
            self.assertEqual(p.rebases, int(cohort_size < b.SIZE))
            self.assertEqual(p.fallbacks, int(cohort_size >= b.SIZE))
            self.assertEqual(p.overlap_rows, cohort_size if cohort_size < b.SIZE else 0)
            self.assertEqual(p.calls, 14 if cohort_size < b.SIZE else 13)
            forward = self.exercise(b.count_aware_forward, rows)
            self.assertEqual(forward.calls, 13)

    def test_budget_counts_every_request(self):
        for strategy in (b.count_aware_forward, b.count_aware_sliding):
            p = b.CountAwareProvider(b.fixture('uniform', 90000), budget=50)
            with self.assertRaises(b.BudgetExceeded):
                strategy(p)
            self.assertEqual(p.calls, 50)

    def test_unstable_duplicate_rejected_not_hidden(self):
        rows = b.fixture('ties', 12001)
        for strategy in (b.count_aware_forward, b.count_aware_sliding):
            p = b.CountAwareProvider(rows)
            query = p.query
            def unstable(lo, hi, page=1, page_size=b.SIZE):
                p.rows = [r for _, r in (rows if page % 2 else reversed(rows))]
                return query(lo, hi, page, page_size)
            p.query = unstable
            with self.assertRaises(b.UnstablePagination):
                strategy(p)

    def test_changed_overlap_row_rejected(self):
        p = b.CountAwareProvider(b.fixture('uniform', 12001))
        query = p.query
        def changed(lo, hi, page=1, page_size=b.SIZE):
            result = query(lo, hi, page, page_size)
            if lo > 0 and page == 1:
                result['data'][0]['total_tokens'] += 1
            return result
        p.query = changed
        with self.assertRaises(b.UnstablePagination):
            b.count_aware_sliding(p)


if __name__ == '__main__':
    unittest.main()
