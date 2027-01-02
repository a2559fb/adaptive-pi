"""Negative checks use temporary fixtures only. No dependence on private evidence."""
from copy import deepcopy
from itertools import combinations
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parent))
from audit_k7c import SIZE, observe, witness, host
from k7c_bounds import minimal, report, wire
from k7c_worlds import evaluate, world
from k7_oracle import CODES


class Evidence(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sources = [world(j) for j in range(SIZE-1)]
        with tempfile.TemporaryDirectory(prefix='k7c-check-') as directory:
            tmp = Path(directory).resolve()
            cls.obs = observe(tmp,cls.sources)
            cls.base = witness(tmp)
        cls.variants, cls.checks = evaluate(cls.sources,cls.obs)
        cls.actual = host(cls.base,cls.obs)

    def test_every_possible_cover_contains_a_minimal_one(self):
        for p in range(8):
            for a in 'PF':
                need = [set(v['delta'][a]) for v in self.variants if v['p']==p and v['changed']]
                covers = [set(c) for c in minimal(CODES[a],need)]
                self.assertTrue(all(not any(d<c for d in covers) for c in covers))
                for size in range(len(CODES[a])+1):
                    for group in combinations(CODES[a],size):
                        self.assertEqual(any(c<=set(group) for c in covers),all(s.intersection(group) for s in need))

    def test_undistinguishable_alternative_is_not_a_free_delivery(self):
        self.assertEqual(minimal(CODES['P'],[]),[[]])
        self.assertEqual(minimal(CODES['F'],[[]]),[])
        variants = deepcopy(self.variants)
        variants[0]['delta']['P'] = []
        d = report(variants,self.checks,self.actual)
        self.assertNotIn(0,d['eligible'])
        self.assertEqual(d['decision'],'NO_PROMOTION')

    def test_correct_on_original_is_not_a_guarantee(self):
        obs = deepcopy(self.obs)
        obs[8]['arms']['F']['content'] = obs[0]['arms']['F']['content']
        v,checks = evaluate(self.sources,obs)
        self.assertFalse(v[0]['passed']['F'])
        d = report(v,checks,self.actual)
        self.assertNotIn(0,d['newNoOld'])
        self.assertEqual(d['decision'],'NO_PROMOTION')

    def test_incorrect_projection_or_log_fails(self):
        for key in ['I1','L','E1','A2','B0']:
            obs = deepcopy(self.obs)
            obs[9]['arms']['F']['out'][key] += ' '
            with self.assertRaisesRegex(ValueError,'observed responses'):
                evaluate(self.sources,obs)
        record = deepcopy(self.base)
        first = next(e for e in record['events'] if e['event']=='result')
        first['bytes'] -= 1
        with self.assertRaisesRegex(ValueError,'result binding'):
            host(record,self.obs)

    def test_no_omitted_disk_or_wrong_file(self):
        for key,changed in [('closed',15),('sources',39),('files',[]),('status',124)]:
            record = deepcopy(self.base)
            record['disk'][key]=changed
            with self.assertRaisesRegex(ValueError,'disk witness'):
                host(record,self.obs)

    def test_only_new_observations_can_count_toward_a_cover(self):
        maximum = self.variants[9]
        self.assertEqual(maximum['delta'],{'P':['E1'],'F':['E1','E2']})
        self.assertEqual([v['changed'] for v in self.variants],[True]*11+[False]*3)
        self.assertGreater(wire(0,'F',[['A0'],['A2']]),wire(0,'F',[['A0','A2']]))
        self.assertGreater(wire(0,'F',[['A0','A2','L']]),wire(0,'F',[['A0','A2']]))


if __name__=='__main__':
    unittest.main()
