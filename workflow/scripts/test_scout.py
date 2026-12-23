import unittest
from scout import classify,advise,geometry

def frame():
    return dict(metrics=dict(faces=0,people=1,board=True,subject=8,surround=67,box=None,
                tone=[14,60,80],warm=30,cool=40,colorful=90,white=0,bands=[40,50,60]),
                meta=dict(seconds=.004,iso=4000,mm=337),guides={},
                targets=[dict(detail=dict(response=2,peak=.9,edges=160,grain=None,blacks=0,whites=0))])

class ScoutTests(unittest.TestCase):
    def test_motion_and_noise_even_with_strong_preview_edges(self):
        a=frame()
        result=advise(a,classify(a))
        self.assertEqual(result['status'],'Check detail')
        self.assertTrue({'Shadow noise risk','Motion risk','Bright background'}<=set(result['warnings']))
        held=advise(a,'Action',dict(grade='Reserve',limits='FN',reason='Soft and noisy'))
        self.assertEqual(held['status'],'Reserve')
        self.assertEqual(held['idea']['check'],'Soft and noisy')
        self.assertEqual(advise(a,'Action',dict(grade='Pending',limits=''))['status'],'Check detail')
        self.assertEqual(advise(a,'Action',dict(grade='Album',limits='N'))['status'],'Known limits')

    def test_people_take_precedence_over_equipment(self):
        a=frame()
        a['metrics']['people']=7
        self.assertEqual(classify(a,True),'Group')
        a['metrics'].update(people=2,faces=2)
        self.assertEqual(classify(a,True),'Documentary')
        a['metrics'].update(people=0,faces=0,board=False)
        self.assertEqual(classify(a,True),'Possible action')
        self.assertEqual(classify(a,False),'Landscape / place')

    def test_perspective_is_distinct_from_rotation(self):
        def upright(x,angle):return dict(v=True,xy=[x,.3,x,.55],angle=angle,length=.25)
        a=frame()
        single=upright(.08,-4)
        self.assertFalse(geometry([single])['diverging'])
        a['guides']=geometry([single,upright(.22,-3),upright(.91,.5)])
        self.assertIn('Perspective',advise(a,'Landscape / place')['warnings'])
        a['guides']=geometry([single,upright(.9,-3.9)])
        self.assertIn('Alignment',advise(a,'Landscape / place')['warnings'])
