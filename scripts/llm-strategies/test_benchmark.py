import unittest
import benchmark as b

class ContractTest(unittest.TestCase):
    def test_count_cap_does_not_cap_offsets(self):
        self.assertTrue(hasattr(b, 'Provider'), 'local provider emulator is not implemented')
        rows = b.fixture('ties', 12001)
        p = b.Provider(rows)
        r = p.query(0, b.END, 11, 1000)
        self.assertEqual((r['total'], r['total_is_capped'], len(r['data'])), (10000, True, 1000))
        exact = b.Provider(rows[:10000]).query(0, b.END, 1, 1000)
        self.assertEqual((exact['total'], exact['total_is_capped']), (10000, False))

class StrategyTest(unittest.TestCase):
    def test_complete_strategies_match_direct_oracle(self):
        self.assertTrue(hasattr(b, 'STRATEGIES'), 'complete strategies are not implemented')
        for kind, count in [('empty', 0), ('small', 37), ('exact', 10000), ('ties', 12001)]:
            rows = b.fixture(kind, count)
            for name, strategy in b.STRATEGIES.items():
                with self.subTest(kind=kind, strategy=name):
                    p = b.Provider(rows)
                    got = strategy(p)
                    self.assertEqual({r['request_id'] for r in got}, {r['request_id'] for _, r in rows})
                    self.assertEqual(b.daily_totals(got), b.direct_oracle(rows))
        p = b.Provider(b.fixture('exact', 10000))
        b.STRATEGIES['forward_short_page'](p)
        self.assertEqual(p.calls, 11, 'exact full final page needs one empty request')

class AdversarialTest(unittest.TestCase):
    def test_unstable_timestamp_order_is_detected(self):
        self.assertTrue(hasattr(b, 'unstable_tie_probe'), 'tie-order counterexample not implemented')
        result = b.unstable_tie_probe()
        self.assertGreater(result['missing_rows'], 0)
        self.assertFalse(result['oracle_equal'])

    def test_inclusive_fractional_boundary_coverage(self):
        rows = b.fixture('small', 37)
        for timestamp in (b.DAY - 1, b.DAY, b.DAY + 1, b.END - 1):
            row = dict(rows[0][1], request_id=f'boundary-{timestamp}',
                       startTime=(b.EPOCH + b.timedelta(microseconds=timestamp)).isoformat())
            rows.append((timestamp, row))
        for name, strategy in b.STRATEGIES.items():
            with self.subTest(strategy=name):
                self.assertEqual(b.daily_totals(strategy(b.Provider(rows))), b.direct_oracle(rows))

if __name__ == '__main__':
    unittest.main()
