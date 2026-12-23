import unittest
import numpy as np
from moments import propose,board_pose

def photo(status='Unreviewed',genre='Action',board=None):
    return dict(status=status,genre=genre,warnings=[],prior=None,orientation=1,
        metrics=dict(board=bool(board),people=1,faces=0,box=None),
        targets=[dict(kind='Person',box=[.4,.3,.6,.6])]+([dict(kind='Board',box=board)] if board else []))

class MomentTests(unittest.TestCase):
    def test_abstain(self):
        f=photo('Reserve')
        self.assertEqual(propose([f,f],[np.zeros(3)]*2)['inspect'],[])
    def test_scene_change(self):
        f=photo(genre='Landscape / place')
        result=propose([f,f,f],[np.zeros(3),np.zeros(3),np.ones(3)])
        self.assertEqual(result['breaks'],[2])
        self.assertEqual(result['inspect'],[0,2])
    def test_board_change_even_with_same_light(self):
        a=photo(board=[.35,.56,.63,.62])
        b=photo(board=[.38,.33,.43,.55])
        self.assertEqual(propose([a,a,b],[np.zeros(3)]*3)['inspect'],[0,2])
        self.assertIsNone(board_pose(photo(board=[.02,.5,.05,.58])))
    def test_preserve_people(self):
        for genre in ['Portrait','Group']:
            f=photo(genre=genre)
            self.assertEqual(propose([f,f],[np.zeros(3)]*2)['inspect'],[0,1])
