import unittest
from subject_focus import assess

def obj(x,y,w,h,soft=False,kind='Person'):
    patches=[dict(point=[x+w/2,y+h*f],edges=350,peak=.4 if soft else .75,response=1.3 if soft else 2.1)
             for f in (.13,.38,.77)]
    return dict(kind=kind,box=[x,y,x+w,y+h],score=.8,patches=patches)

class SubjectFocusTests(unittest.TestCase):
    def test_scale_and_detail_required_for_depth(self):
        near=obj(.4,.2,.2,.6)
        far=obj(.65,.3,.08,.17,True)
        result=assess(dict(objects=[far,near]))
        self.assertEqual(result['kind'],'Possible depth separation')
        self.assertEqual(result['targets'][0]['point'],near['patches'][0]['point'])
        for other in (obj(.7,.2,.15,.5,True),obj(.65,.3,.08,.17)):
            self.assertNotEqual(assess(dict(objects=[near,other]))['kind'],'Possible depth separation')
        self.assertNotEqual(assess(dict(objects=[obj(.4,.2,.2,.6,True),far]))['kind'],'Possible depth separation')

    def test_equal_people_are_not_background(self):
        result=assess(dict(objects=[obj(i,.25,.12,.5,i==.7) for i in (.1,.4,.7)]))
        self.assertEqual(result['kind'],'Group coverage')
        self.assertEqual(len(result['targets']),3)

    def test_rider_and_boat(self):
        boat=obj(.35,.1,.3,.23,kind='Boat')
        rider=obj(.48,.45,.04,.1)
        result=assess(dict(objects=[boat,rider]))
        self.assertEqual(result['kind'],'Small figure below boat')
        self.assertEqual(result['targets'][0]['point'],rider['patches'][0]['point'])
        self.assertIsNone(assess(dict(objects=[boat,obj(.8,.45,.04,.1)])))

    def test_wing_overlap(self):
        result=assess(dict(objects=[obj(.35,.4,.12,.3),obj(.19,.1,.28,.49,kind='Board')]))
        self.assertEqual(result['kind'],'Athlete and equipment')
        self.assertGreater(result['targets'][0]['point'][0],.41)
        self.assertEqual(result['targets'][1]['name'],'Equipment')

    def test_nothing_to_compare(self):
        self.assertIsNone(assess(dict(objects=[])))
