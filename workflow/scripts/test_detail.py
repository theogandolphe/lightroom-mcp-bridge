import unittest
import numpy as np
from PIL import Image, ImageFilter
from detail import measure, hints, repeated

class DetailTests(unittest.TestCase):
    def test_focus(self):
        bars=np.tile(np.where(np.arange(224)%48<24,40,190),(160,1)).astype('uint8')
        clear=Image.fromarray(bars)
        soft=clear.filter(ImageFilter.GaussianBlur(3))
        a,b=measure(clear),measure(soft)
        self.assertNotIn('Focus',hints(a))
        self.assertIn('Focus',hints(b))
        self.assertNotIn('Focus',repeated([a,a,b]))
        self.assertIn('Focus',repeated([a,b,b]))

    def test_grain_and_missing_information(self):
        flat=measure(Image.new('L',(224,160),48))
        self.assertIn('Few edges',hints(flat))
        self.assertNotIn('Focus',hints(flat))
        self.assertNotIn('Grain',hints(flat))
        noise=np.random.default_rng(57).normal(48,6,(160,224)).astype('uint8')
        self.assertIn('Grain',hints(measure(Image.fromarray(noise))))
        high=measure(Image.new('L',(224,160),255))
        self.assertIsNone(high['grain'])
        self.assertIn('Bright tones',hints(high))
        self.assertIn('Deep shade',hints(measure(Image.new('L',(224,160),1))))
