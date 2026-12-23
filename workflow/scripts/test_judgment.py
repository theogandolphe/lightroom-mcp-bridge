import unittest
import numpy as np
from judgment import FIELDS, GRADES, rank, evaluate, held_out
from test_editorial import plan, PROFILE, evidence, frame, grade


def invented_model():
    """Four sessions of made-up measurements where a few fields follow the grade."""
    rng=np.random.default_rng(7)
    examples=[]
    for session in range(1,5):
        for i in range(24):
            grade=i%3
            x=rng.normal(size=len(FIELDS))
            x[:3]+=2*(grade-1)
            examples.append([f'preview-{session}-{i}',session,grade,x.tolist()])
    return dict(fields=list(FIELDS),grades=list(GRADES),examples=examples,
                sessions={e[0]:e[1] for e in examples})


class JudgmentTests(unittest.TestCase):
    def test_session_exclusion(self):
        model=invented_model()
        result=evaluate(model)
        self.assertEqual((result['n'],result['strong'],result['reserve'],result['sessions']),(96,32,32,4))
        self.assertEqual(sum(map(sum,result['matrix'])),96)
        # Chance would put 10 Strong frames in the first 30.
        self.assertGreater(result['topStrong'],24)
        key,session,_,x=model['examples'][0]
        def prediction():return held_out(model,[key],np.array([x]))[0]
        before=prediction()
        for r in model['examples']:
            if r[1]==session:r[2]=(r[2]+1)%3
        np.testing.assert_array_equal(before,prediction())
        del model['sessions'][key]
        with self.assertRaises(ValueError):prediction()

    def test_routes(self):
        items=[dict(evidence(str(i),'Documentary'),sequence=1,metrics={},targets=[],warnings=[]) for i in range(7)]
        items[0]['earlier']={'grade':'Hero'}
        items[1]['earlier']={'grade':'Reserve'}
        items[2]['genre']='Group'
        items[3]['warnings']=['Highlight check']
        items[4]['earlier']={'grade':'Reserve'}
        report=plan([frame(x['key'],'pending') for x in items],items,[],PROFILE,{}, {},{'4':grade('4')})
        self.assertEqual([r['key'] for r in report['rows'] if r['held']],['1'])
        ordered=rank(items,report,np.tile([.01,.09,.9],(7,1)),np.zeros((7,22)))
        self.assertEqual([r['route'] for r in sorted(ordered,key=lambda r:r['key'])],
                         ['Reviewed','Hold','Coverage','Inspect','Reviewed','Creative review','Album'])

    def test_score_cannot_hold(self):
        item=dict(evidence('rider'),sequence=3,metrics={'people':1,'subject':None},
                  targets=[dict(kind='Person',box=[.2,.2,.6,.8]),dict(kind='Board',box=[.2,.3,.5,.4])])
        report=plan([frame('rider','pending')],[item],[],PROFILE,{}, {},{})
        row=rank([item],report,np.array([[.98,.01,.01]]),np.zeros((1,22)))[0]
        self.assertEqual(row['route'],'Inspect')
        self.assertIn('Raised board',row['cue'])
