import unittest

import v14_opportunity as o


class V14Opportunity(unittest.TestCase):
    def test_four_kinds_and_projection(self):
        absent = o.opportunity("absent", reason="completed_before_window")
        self.assertEqual(o.project(absent), (0.0, 0.0))
        self.assertEqual(absent["kind"], "absent")
        observed = o.opportunity("observed", value=10, reason="known_suffix")
        self.assertEqual(o.project(observed), (10.0, 10.0))
        bounded = o.opportunity("bounded", lower=0, upper=10, reason="restore_unknown")
        self.assertEqual(o.project(bounded), (0.0, 10.0))
        unknown = o.opportunity("unknown", reason="missing_tail")
        self.assertIsNone(o.project(unknown))
        with self.assertRaises(ValueError):
            o.opportunity("mystery")
        with self.assertRaises(ValueError):
            o.opportunity("bounded", lower=10, upper=5)

    def test_ratio_bounds_and_strict_union_exclusion(self):
        total = (20_000_000.0, 20_000_000.0)
        self.assertEqual(o.ratio_interval((9_999_999.0, 9_999_999.0), total)[0], 0.49999995)
        self.assertTrue(o.below_threshold_upper((5_998_000.0, 5_998_000.0), total, 0.30))
        self.assertFalse(o.below_threshold_upper((6_000_000.0, 6_000_000.0), total, 0.30))
        self.assertFalse(o.below_threshold_upper((5_000_000.0, 9_000_000.0), total, 0.30))
        self.assertFalse(o.below_threshold_upper(None, total, 0.30))


if __name__ == "__main__":
    unittest.main()
