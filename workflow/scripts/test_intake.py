import unittest
from tempfile import TemporaryDirectory
from pathlib import Path
from intake import group,intake
from graded_album import read
from shortlist import subset

class IntakeTests(unittest.TestCase):
    def test_collision_sequence_and_sessions(self):
        def raw(day,folder,sec,n):
            return dict(stem='DSC00001',path=f'{folder}/DSC00001.ARW',
                        time=f'2025:08:{day:02} 12:01:{sec:02}',key=str(n)*64)
        rows=[raw(2,'B',4,3),raw(1,'A',1,1),raw(1,'A',4,2),raw(2,'C',5,4)]
        rows[2].update(stem='DSC00002',path='A/DSC00002.ARW')
        group(rows)
        self.assertEqual([x['session'] for x in rows],[1,1,2,3])
        self.assertEqual([x['sequence'] for x in rows],[1,1,2,3])
        self.assertEqual(len(set(x['label'] for x in rows)),4)
    def test_unusable_files_are_accounted_for(self):
        with TemporaryDirectory() as td:
            root=Path(td)/'source'
            root.mkdir()
            for name in ['._missing.ARW','empty.arw','video.mp4']:(root/name).write_bytes(b'bad')
            out=Path(td)/'project'
            with self.assertRaises(ValueError):intake(root,out,'demo',root/'demo.lrcat')
            report=read(out/'skipped.json')
            self.assertEqual(report['ignored'],{'AppleDouble':1,'.mp4':1})
            self.assertEqual(report['unreadable'][0]['path'],'empty.arw')
            with self.assertRaises(ValueError):intake(root,root/'test','demo',root/'demo.lrcat')
if __name__=='__main__':unittest.main()
