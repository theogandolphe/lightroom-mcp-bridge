import unittest
from pathlib import Path
import json,tempfile
import numpy as np
from sightline import waterline,framing,detail_check,attach
from camera_detail import anchors


class CaptureTests(unittest.TestCase):
    def test_broken_line_and_overlap(self):
        y,x=np.indices((640,960))
        image=np.where(y<320+(x-480)*np.tan(np.radians(2)),152,95)
        image[:,430:535]=30
        result=waterline(image)
        self.assertAlmostEqual(result['angle'],2,delta=.4)
        rider=dict(targets=[dict(kind='Person',box=[.45,.3,.55,.55])])
        line=dict(result,aspect=1.5)
        self.assertEqual(framing(rider,line)['zone'],'legs')
        self.assertIsNone(framing(rider,dict(line,support=20)))
        self.assertIsNone(framing(rider,dict(line,strength=3)))
        self.assertIsNone(waterline(np.zeros((32,48))))

    def test_group_and_missing_evidence(self):
        weak=dict(response=1.4,peak=.48,edges=160)
        points=[dict(weak,kind=k) for k in ['Head','Torso','Board']]
        self.assertIn('head, torso, board',detail_check(points,False))
        self.assertFalse(detail_check(points,True))
        self.assertFalse(detail_check([dict(p,peak=None) for p in points],False))
        self.assertIn('1 of 2',detail_check(points+[dict(weak,kind='Face'),dict(weak,kind='Face',peak=.81)],True))

    def test_same_sequence_only(self):
        with tempfile.TemporaryDirectory() as folder:
            dest=Path(folder)
            (dest/'v1').mkdir()
            (dest/'lines-v1').mkdir()
            items=[]
            for i,seq,level in [(1,7,.5),(2,8,.7),(3,7,.7)]:
                items.append(dict(index=i,key=str(i),label=str(i),genre='Action',session=1,sequence=seq,
                    targets=[dict(kind='Person',box=[.4,.3,.6,.55])],metrics=dict(people=1)))
                (dest/'v1'/f'{i}.jpg').touch()
                (dest/'lines-v1'/f'{i}.json').write_text(json.dumps(dict(angle=1,aspect=1.5,y=level,support=42,strength=18)))
            attach(dest,items)
            self.assertEqual(items[0]['compare'],'3')
            self.assertNotIn('compare',items[1])
            self.assertEqual([k for k,_ in anchors(items[0])],['Head','Torso','Lower body'])
