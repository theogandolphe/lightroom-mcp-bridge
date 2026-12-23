import json, tempfile, unittest
from pathlib import Path
from desk import Shoot
from editorial import plan, reviewed, digest, read
from publish import sequence

PROFILE=read(Path(__file__).resolve().parents[1]/'editorial-profile.json')


def frame(key, decision='select', tags=None):
    return dict(key=key,label=key,chapter='Chapter',tags=tags or [],decision=decision)


def evidence(key,genre='Action',status='Unreviewed'):
    return dict(key=key,label=key,session=2,orientation=1,genre=genre,warnings=['Dark subject'],status=status,idea={})


def grade(key,copy=1):
    return dict(source=key,copy=copy,grade='Strong',sha256='hash'+key,regions=[[.2,.3],[.2,.6],[.7,.8]],limits='',reason='Fine detail')


class EditorialTests(unittest.TestCase):
    def test_session_cannot_substitute_for_confirmed_rider(self):
        frames=[frame('a','pending'),frame('b')]
        result=plan(frames,[evidence('a'),evidence('b')],[],PROFILE,{}, {'Rider':['a']},{'b':grade('b')})
        self.assertEqual([r['state'] for r in result['coverage']],['Missing','Reviewed'])
        self.assertEqual(result['rows'][0]['key'],'a')
        self.assertIn(PROFILE['checks']['backlight'][0],result['rows'][0]['checks'])
        with self.assertRaises(ValueError):
            plan(frames,[evidence('a'),evidence('b')],[],PROFILE,{}, {'Rider':['other']},{})

    def test_held_group_does_not_count(self):
        for mark,status in [('Hold','Reviewed'),('Keep','Reserve')]:
            report=plan([frame('a')],[evidence('a','Group',status)],[],PROFILE,{'a':mark},{},{})
            self.assertEqual(report['coverage'][0]['state'],'Missing')
            self.assertIn('Resolve hold',report['rows'][0]['issues'])

    def test_partial_native_review(self):
        rows=[{'Lightroom ID':1,'Original stem':'a','SHA256':'hasha'},
              {'Lightroom ID':2,'Original stem':'b','SHA256':'hashb'}]
        a=grade('a')
        b=dict(grade('b',2),grade=None,regions=[])
        self.assertEqual(reviewed(rows,[a,b]),{1:a})
        for records in [[a,a],[dict(a,sha256='stale')],[dict(a,regions=[])]]:
            with self.assertRaises(ValueError):reviewed(rows,records)

    def test_candidate_is_not_hero(self):
        f=frame('a',tags=['candidate'])
        report=plan([f],[evidence('a',status='Reviewed')],[],PROFILE,{},{},{})
        self.assertIn('Candidate on hold',report['rows'][0]['issues'])
        self.assertEqual(sequence([f],[grade('a')],{}, {})[0]['grade'],'Strong')
        self.assertEqual(sequence([f],[grade('a')],{'a':'hasha'}, {})[0]['grade'],'Hero')
        for g in [dict(grade('a'),grade='Album'),dict(grade('a'),sha256='other')]:
            with self.assertRaises(ValueError):sequence([f],[g],{'a':'hasha'},{})

    def test_delivery_order_and_exclusions(self):
        frames=[frame(k,tags=['story'] if k in 'bc' else []) for k in 'abcde']
        grades=[grade(k) for k in 'abcde']
        grades[2]['grade']='Reserve'
        out=sequence(frames,grades,{}, {'e':'Hold'})
        self.assertEqual([x['key'] for x in out],['b','a','d'])

    def test_native_record_and_concurrent_review(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            def save(path,data):
                path.parent.mkdir(parents=True,exist_ok=True)
                path.write_text(json.dumps(data))
            f=frame('a')
            save(root/'sources.json',dict(slug='trip',rows=[f]))
            save(root/'cut.json',dict(revision='01',frames=[f],sources=digest((root/'sources.json').read_bytes())))
            src=root/'proof.jpg'
            src.write_bytes(b'proof')
            sha=digest(src.read_bytes())
            save(root/'state/release/trip-01/delivery.json',dict(result=[dict(key='a',copy=1,hash=sha,path=str(src))]))
            save(root/'editions/trip-01/review/review.json',[dict(grade('a'),grade=None,sha256=sha)])
            first,other=Shoot(root),Shoot(root)
            self.assertTrue(first.assign('a','Group'))
            self.assertEqual(read(root/'coverage.json'),{'Group':['a']})
            self.assertFalse(first.assign('a','Group'))
            with self.assertRaises(ValueError):first.assign('a')
            with self.assertRaises(ValueError):first.grade_export('a',[],'Album','N','grain')
            first.grade_export('a',grade('a')['regions'],'Album','N','grain')
            self.assertEqual(Shoot(root).reviews[1]['grade'],'Album')
            with self.assertRaises(ValueError):other.grade_export('a',grade('a')['regions'],'Strong','','fine')


if __name__=='__main__':unittest.main()
