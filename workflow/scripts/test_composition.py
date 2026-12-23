import unittest
from PIL import Image
from composition import boxes_crop,guides,landscape

class Framing(unittest.TestCase):
    def test_crops(self):
        f=dict(width=1500,height=1000,anchor=[.44,.3,.56,.7],boxes=[dict(box=[.4,.25,.61,.8])])
        a=boxes_crop(f,1,'right')
        b=boxes_crop(f,1,'left')
        self.assertGreater(a[0],b[0])
        self.assertIsNone(boxes_crop(f,.5,'still'))
        f['boxes']+=[dict(box=[.01,.1,.99,.9])]
        self.assertIsNone(boxes_crop(f,1,'right'))
        f['border']=['top']
        self.assertIsNone(boxes_crop(f,16/9,'still'))

    def test_no_reference(self):
        blank=Image.new('RGB',(900,600),'gray')
        self.assertEqual(landscape(blank),dict(border=[],boundary=[]))
        self.assertEqual(guides([]),dict(horizontal=[],vertical=[]))
