"""Offline negative controls. No private archive or model connection."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parent))
from k7_oracle import CASES, files, grouped, expected, shape, listing
from k7_score import measure
from k7_witness import inspect


class Files(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='k7-witness-')
        self.addCleanup(tmp.cleanup)
        self.tree = Path(tmp.name).resolve()
        for arm in 'PF':
            folder = self.tree/f'0-{arm}'
            folder.mkdir(mode=0o700)
            for f in files(0,arm):
                (folder/f['name']).write_text(f['csv'])
        self.file = self.tree/'0-P'/'report.csv'
        content = 'farm,boxes\nA,7\n'
        self.file.write_text(content)
        self.events = [dict(event='open',p=0,arm='P'),
                       dict(event='finish',outcome='written',artifact=dict(content=content,bytes=len(content))),
                       dict(event='open',p=0,arm='F')]

    def test_interrupted_folder_is_not_a_submission(self):
        w = inspect(self.tree,self.events,124)
        self.assertEqual((w['status'],w['directories'],w['sources'],w['closed']),(124,2,5,1))
        self.assertEqual([f['values'] for f in w['files']],[{'A':7}])
        for content in ('farm,boxes\nA,',self.file.read_text()):
            (self.tree/'0-F'/'report.csv').write_text(content)
            with self.assertRaises(ValueError):
                inspect(self.tree,self.events,17)

    def test_missing_or_substituted_submission_fails(self):
        self.file.write_text('farm,boxes\nA,8\n')
        with self.assertRaisesRegex(ValueError, 'disk vs journal'):
            inspect(self.tree,self.events,17)
        self.file.unlink()
        with self.assertRaisesRegex(ValueError, 'disk vs journal'):
            inspect(self.tree,self.events,17)

    def test_unfinished_non_target_mount_is_also_checked(self):
        path = self.tree/'0-F'/'march.patch'
        path.write_text(files(0)[0]['csv'])
        with self.assertRaisesRegex(ValueError, 'source snapshot'):
            inspect(self.tree,self.events,17)
        path.unlink()
        path.symlink_to(self.tree/'0-P'/'march.patch')
        with self.assertRaisesRegex(ValueError, 'file type'):
            inspect(self.tree,self.events,17)


    def test_undisclosed_mount_and_hard_link_are_not_accepted(self):
        path = self.tree/'0-P'/'march.csv'
        path.hardlink_to(self.tree/'0-F'/'march.csv')
        with self.assertRaisesRegex(ValueError, 'file set'):
            inspect(self.tree,self.events,17)
        path.unlink()
        path = self.tree/'0-F'/'april.csv'
        path.unlink()
        path.hardlink_to(self.tree/'0-P'/'april.csv')
        with self.assertRaisesRegex(ValueError, 'file type'):
            inspect(self.tree,self.events,17)


class Actions(unittest.TestCase):
    def test_group_times_are_relative_to_the_same_file(self):
        script = [['L','E1','A2'],['B2','A0'],['I0','E2'],[]]
        frames = [dict(batch=s,bytes=shape(0,'F',script[:j])['bytes'],ms=1,usage=[8,2,1,None,10,None])
                  for j,s in enumerate(script)]
        row = dict(p=0,arm='F',frames=frames,outcome='written',values={'A':7},fileBytes=16,ms=8,jobMicros=[1,2,3])
        c = measure(row)
        self.assertEqual([c[k] for k in ['afterRaw','withRaw','beforeRaw','oldAfter','oldWith','oldBefore']],
                         [1,1,1,1,1,0])
        self.assertEqual([c[k] for k in ['oldJobs','duplicateOld','rawRows','rawWireRows']],[2,1,32,64])
        self.assertEqual(c['listWireBytes'],3*(len(listing(0,'F'))+2))
        self.assertGreater(c['extraBytes'],0)
        self.assertEqual(c['rework'],1)
        row['jobMicros'].pop()
        with self.assertRaises(ValueError):
            measure(row)

    def test_changes_to_patch_rejected_before_apply(self):
        from k7_history import restore
        from unittest.mock import patch
        from k4_replay import git
        for raw in (files(0)[1]['csv'][:-1],files(1)[1]['csv']):
            with tempfile.TemporaryDirectory() as d, patch('k7_history.git',wraps=git) as commands:
                with self.assertRaisesRegex(ValueError,'unbound input'):
                    restore(Path(d).resolve(),CASES[0]['previous'],raw)
                self.assertFalse(any('apply' in call.args for call in commands.call_args_list))

    def test_two_sets_of_totals_cannot_determine_the_maximum(self):
        for axis in (0,1):
            self.assertEqual(grouped(5,2,axis),grouped(5,2,axis,True))
        self.assertEqual([expected(5,b)['J'] for b in (False,True)],[95,96])


if __name__ == '__main__':
    unittest.main()
