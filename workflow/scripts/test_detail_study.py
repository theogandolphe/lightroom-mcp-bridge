import unittest
from detail_study import recipe,assess


class DetailStudyTests(unittest.TestCase):
    def setUp(self):
        self.frame=dict(edit=dict(set=dict(Exposure2012=.3,LuminanceSmoothing=18),masks=[]))
        self.settings=dict(Sharpness=40,SharpenRadius=1,SharpenDetail=25,SharpenEdgeMasking=72)
        self.samples=[dict(dark=40,grain=1.8,peak=.75,response=2,edges=400)]*3

    def test_no_rescue_by_sharpening(self):
        def variants(grade,limits):
            return recipe(self.frame,dict(grade=grade,limits=limits),self.settings,self.samples)[0]
        self.assertFalse(variants('Reserve','FN'))
        self.assertFalse(variants('Strong',''))
        self.assertEqual(len(variants('Album','FN')),1)
        a,b=variants('Album','N')
        self.assertEqual(a['edit']['denoise'],b['edit']['denoise'])
        self.assertEqual(a['edit']['set']['LuminanceSmoothing'],0)
        self.assertEqual(self.frame['edit']['set']['LuminanceSmoothing'],18)
        self.assertEqual(a['edit']['set']['Sharpness'],40)
        self.assertEqual(b['edit']['set']['Sharpness'],50)

    def test_shadow_samples_and_evidence(self):
        weak=[dict(s,dark=0,grain=None,peak=None) for s in self.samples]
        self.assertFalse(recipe(self.frame,dict(grade='Album',limits='N'),self.settings,weak)[0])
        self.assertIsNone(assess(self.samples,weak,'N')['grain'])
        changed=[dict(s,grain=.9,peak=.55) for s in self.samples]
        result=assess(self.samples,changed,'FN')
        self.assertEqual(result['grain'],-50)
        self.assertIn('Check for lost edge detail.',result['flags'])
        self.assertIn('Keep the original focus limit.',result['flags'])
