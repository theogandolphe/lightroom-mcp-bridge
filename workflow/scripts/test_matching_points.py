import unittest
from project import matching_points


class DetailComparison(unittest.TestCase):
    current = dict(CropLeft=.25, CropRight=.75, CropTop=.25, CropBottom=.75, CropAngle=1.24)
    old = dict(CropLeft=.125, CropRight=.625, CropTop=0, CropBottom=1, CropAngle=1.24)

    def test_offset_and_different_aspect_ratio(self):
        self.assertEqual(matching_points([(.25,.75),(.5,.25)],self.current,self.old),
                         [(.5,.625),(.75,.375)])

    def test_no_false_comparison(self):
        for old in [dict(self.old,CropAngle=0),dict(self.old,CropLeft=.75),self.old]:
            with self.assertRaises(ValueError):
                matching_points([(.9,.4)],self.current,old)
