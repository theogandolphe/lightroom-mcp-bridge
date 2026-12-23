from copy import deepcopy
from unittest import TestCase
from auto_edit import caution, framing, propose, revise, recommend


def evidence():
    return dict(genre='Action',warnings=[],meta=dict(iso=500),
                idea=dict(role='Action',trial='Separate the rider.'),
                targets=[dict(kind='Person',box=[.35,.28,.62,.72]),dict(kind='Board',box=[.29,.68,.55,.76])],
                metrics=dict(faces=0,people=1,box=[.35,.28,.62,.72],subject=10,surround=34,
                             tone=[6,27,68],bands=[24,32,35],white=.01,black=1,cool=61,colorful=57))


def rendered(x):
    return dict(metrics=deepcopy(x['metrics']),wb=dict(Temperature=5100,Tint=10),size=(1200,1800))


class AutoTests(TestCase):
    def test_hold_and_risk(self):
        x=evidence()
        task=dict(held=False,mark='Keep')
        self.assertFalse(caution(x,task))
        for flags in [['Motion risk','Shadow noise risk'],['Focus'],['Perspective'],['Alignment']]:
            self.assertTrue(caution(dict(x,warnings=flags),task))
        self.assertTrue(caution(x,dict(task,held=True)))

    def test_crops(self):
        x=evidence()
        self.assertLess(framing(x)['scale'],1)
        x['targets'][1]['box'][0]=.02
        self.assertIsNone(framing(x))
        self.assertIsNone(framing(dict(evidence(),genre='Group')))

    def test_local_light_not_global_lift(self):
        x=evidence()
        f=propose(dict(tags=[]),x)
        a=rendered(x)
        a['metrics'].update(faces=1,box=[.51,.25,.6,.33])
        b=revise(f,x,a)
        self.assertEqual(len(f['edit']['masks']),1)
        self.assertEqual(b['edit']['masks'][1]['kind'],'radial')
        self.assertEqual(f['edit']['set']['Exposure2012'],b['edit']['set']['Exposure2012'])
        self.assertEqual(recommend(x,a['metrics'],dict(a['metrics'],subject=38))[0],'First')

    def test_outline(self):
        x=evidence()
        x['idea']['role']='Silhouette'
        f=propose(dict(tags=[]),x)
        b=revise(f,x,rendered(x))
        self.assertNotIn('subject',[m['kind'] for m in b['edit']['masks']])
        self.assertGreater(b['edit']['set']['Temperature'],5100)
        self.assertEqual(recommend(x,x['metrics'],dict(x['metrics'],subject=5))[0],'Second')

    def test_vertical_portrait_and_highlights(self):
        x=evidence()
        x['genre']='Portrait'
        x['metrics'].update(faces=1,box=[.4,.1,.6,.31])
        f=propose(dict(tags=[]),x)
        p=rendered(x)
        b=revise(f,x,p)
        self.assertEqual(b['edit']['crop']['ratio'],'4:5')
        self.assertGreater(b['edit']['set']['Exposure2012'],f['edit']['set']['Exposure2012'])
        p['metrics']['white']=2.3
        self.assertLess(revise(f,x,p)['edit']['set']['Exposure2012'],f['edit']['set']['Exposure2012'])

    def test_abstains(self):
        x=evidence()
        m=x['metrics']
        self.assertEqual(recommend(x,m,m)[0],'Review')
        self.assertEqual(recommend(x,dict(m,white=3),dict(m,black=6))[0],'Review')
        self.assertEqual(recommend(x,m,dict(m,people=0))[0],'First')
