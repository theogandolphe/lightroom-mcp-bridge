import unittest
import numpy as np
from subjects import propose,suppress

class Targets(unittest.TestCase):
    def test_one_face_two_scales(self):
        face=('Face',.95,np.array([.1,.1,.8,.8]),np.array([[.6,.4],[.4,.4]]))
        self.assertEqual(len(suppress([face,face])),1)
        self.assertEqual(len(propose((500,500),[face],[],[])),1)
        points=propose((3000,2000),[face],[],[])
        self.assertEqual([x[1] for x in points],[.4,.6])
        self.assertEqual(propose((1000,800),[],[],[]),[])

    def test_tentative_board_label(self):
        board=('Board',.23,np.array([.1,.2,.5,.8]),None)
        self.assertTrue(propose((2000,2000),[],[],[board])[0][0].startswith('Possible'))
