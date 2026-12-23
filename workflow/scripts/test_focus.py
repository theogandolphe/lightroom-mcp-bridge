import unittest
from PIL import Image
from focus import compare,outside,silhouette_point
from focus_audit import audit

def patch(peak=.7,response=2,edges=150,name='Scene'):
    return dict(name=name,point=[.5,.45],peak=peak,response=response,edges=edges)

class FocusTest(unittest.TestCase):
    def test_no_background_verdict_from_one_glint(self):
        t=patch(.50,1.6,name='Face')
        self.assertFalse(compare(dict(subjects=[t],scene=[patch()]))['flags'])
        self.assertFalse(compare(dict(subjects=[t],scene=[patch(),patch(edges=4)]))['flags'])
        self.assertIn('Sharper surroundings',compare(dict(subjects=[t],scene=[patch(),patch()]))['flags'])

    def test_no_subject_inference_from_empty_scene(self):
        p=compare(dict(subjects=[],scene=[patch(.42,1.3)]*3))
        self.assertEqual(p['flags'],['Scene softness'])
        self.assertIsNone(p['target'])
        self.assertFalse(compare(dict(subjects=[patch(edges=12)],scene=[]))['flags'])

    def test_scene_sample_excludes_subject_edges(self):
        boxes=[[.4,.3,.6,.7]]
        self.assertFalse(outside((.32,.4),boxes,(1000,1000)))
        self.assertTrue(outside((.20,.4),boxes,(1000,1000)))
        self.assertFalse(outside((.01,.4),boxes,(1000,1000)))

    def test_silhouette_shift_needs_contiguous_dark_area(self):
        im=Image.new('L',(1000,600),160)
        pt=[.5,.5]
        im.paste(10,(525,0,535,600))
        self.assertEqual(silhouette_point(im,pt),pt)
        im.paste(10,(525,0,555,600))
        self.assertEqual(silhouette_point(im,pt),[.53,.5])
        self.assertEqual(silhouette_point(im,[.54,.5]),[.54,.5])

    def test_audit_does_not_double_count(self):
        r=dict(grade='Album',limits='F',signals=['Focus'],focus=dict(flags=['Subject softness']))
        x=dict(label='A',warnings=['Motion risk'],prior=r)
        report=audit([x,dict(x,label='B',prior=None)])
        self.assertEqual(report['Focus limit']['combined'],1)
        self.assertEqual(report['All']['added'],[])
