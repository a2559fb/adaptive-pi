"""Offline negative controls. No private archive or model connection."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parent))
from k3_oracle import CASES, grouped, expected, shape, listing
from k3_score import measure
from k3_witness import inspect


class Files(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='k3-witness-')
        self.addCleanup(tmp.cleanup)
        self.tree = Path(tmp.name).resolve()
        for arm in 'DM':
            folder = self.tree/f'0-{arm}'
            folder.mkdir(mode=0o700)
            for f in CASES[0]['files']:
                (folder/f['name']).write_text(f['csv'])
        self.file = self.tree/'0-D'/'report.csv'
        content = 'plant,units\nA,7\n'
        self.file.write_text(content)
        self.events = [dict(event='open',p=0,arm='D'),
                       dict(event='finish',outcome='written',artifact=dict(content=content,bytes=len(content))),
                       dict(event='open',p=0,arm='M')]

    def test_interrupted_folder_is_not_a_submission(self):
        w = inspect(self.tree,self.events,124)
        self.assertEqual((w['status'],w['directories'],w['sources'],w['closed']),(124,2,16,1))
        self.assertEqual([f['values'] for f in w['files']],[{'A':7}])
        for content in ('plant,units\nA,',self.file.read_text()):
            (self.tree/'0-M'/'report.csv').write_text(content)
            with self.assertRaises(ValueError):
                inspect(self.tree,self.events,17)

    def test_missing_or_substituted_submission_fails(self):
        self.file.write_text('plant,units\nA,8\n')
        with self.assertRaisesRegex(ValueError, 'disk vs journal'):
            inspect(self.tree,self.events,17)
        self.file.unlink()
        with self.assertRaisesRegex(ValueError, 'disk vs journal'):
            inspect(self.tree,self.events,17)

    def test_unfinished_non_target_mount_is_also_checked(self):
        path = self.tree/'0-M'/'tools.csv'
        path.write_text(CASES[0]['files'][0]['csv'])
        with self.assertRaisesRegex(ValueError, 'source snapshot'):
            inspect(self.tree,self.events,17)
        path.unlink()
        path.symlink_to(self.tree/'0-D'/'tools.csv')
        with self.assertRaisesRegex(ValueError, 'file type'):
            inspect(self.tree,self.events,17)


class Actions(unittest.TestCase):
    def test_group_times_are_relative_to_the_same_file(self):
        script = [['L','E4','A4'],['B4','A7'],['I7','E0'],[]]
        frames = [dict(batch=s,bytes=shape(0,'D',script[:j])['bytes'],ms=1,usage=[8,2,1,None,10,None])
                  for j,s in enumerate(script)]
        row = dict(p=0,arm='D',frames=frames,outcome='written',values={'A':7},fileBytes=16,ms=8,jobMicros=[1,2,3])
        c = measure(row)
        self.assertEqual([c[k] for k in ['afterRaw','withRaw','beforeRaw','afterList','withList','beforeList']],
                         [1,1,1,2,1,0])
        self.assertEqual([c[k] for k in ['otherJobs','otherReads','rawRows','rawWireRows']],[1,1,120,312])
        self.assertEqual(c['listWireBytes'],3*(len(listing(0))+7))
        self.assertEqual(c['attachedBytes'],0)
        self.assertEqual(c['rework'],1)
        row['jobMicros'].pop()
        with self.assertRaises(ValueError):
            measure(row)

    def test_two_sets_of_totals_cannot_determine_the_maximum(self):
        for axis in (0,1):
            self.assertEqual(grouped(6,2,axis),grouped(6,2,axis,True))
        self.assertEqual([expected(6,b)['A'] for b in (False,True)],[96,97])


if __name__ == '__main__':
    unittest.main()
