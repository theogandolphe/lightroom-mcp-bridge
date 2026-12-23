import unittest
from copy import deepcopy
from trials import propose,verify_decisions

class Trials(unittest.TestCase):
    def test_variants(self):
        for mono in [False,True]:
            frame={'edit':{'set':{'Saturation':-100 if mono else 0},'crop':{'scale':.92}}}
            initial=deepcopy(frame)
            ev={'levels':[45,87],'metric':{'black':9,'colorful':0 if mono else 42}}
            a,b=[propose(frame,ev,k) for k in ('light','contrast')]
            self.assertEqual(frame,initial)
            self.assertEqual(a['edit']['set']['Saturation']==-100,mono)
            self.assertEqual(b['edit']['set']['Saturation']==-100,not mono)
            self.assertEqual(a['edit']['crop'],b['edit']['crop'])
            self.assertLessEqual(a['edit']['masks'][0]['set']['exposure'],.34)
            with self.assertRaises(ValueError):propose(a,ev,'light')

    def test_decision_binding(self):
        hashes={'base':'a','light':'b','contrast':'c'}
        items=[dict(name='photo',frames=[dict(branch=k,sha=v) for k,v in hashes.items()])]
        review=dict(winner='base',notes={k:'Checked' for k in hashes},hashes=hashes,reason='Keep the earlier sky')
        verify_decisions(items,{'photo':review})
        for change in [dict(winner='missing'),dict(reason=''),dict(hashes={'base':'d'}),dict(notes={})]:
            with self.assertRaises(ValueError):verify_decisions(items,{'photo':dict(review,**change)})

class FieldTrials(unittest.TestCase):
    def test_package_checks_bytes_and_preserves_prior_selection(self):
        import tempfile,hashlib
        from pathlib import Path
        from trials import package
        with tempfile.TemporaryDirectory() as tmp:
            dest=Path(tmp)
            source=dest/'test render.jpg'
            f=dict(branch='base',url='test%20render.jpg',copy=1,sha=hashlib.sha256(b'accepted').hexdigest())
            items=[dict(name='photo',genre='Action',frames=[f],review=dict(winner='base',reason='Keep'))]
            source.write_bytes(b'changed')
            with self.assertRaises(ValueError):package(dest,items)
            self.assertFalse((dest/'Selected').exists())
            source.write_bytes(b'accepted')
            package(dest,items)
            self.assertEqual((dest/'Selected/001 photo.jpg').read_bytes(),b'accepted')
            with self.assertRaises(FileExistsError):package(dest,items)

    def test_fixed_composition_and_silhouette(self):
        f=dict(edit={'set':{'Temperature':5500,'Saturation':-12},'crop':{'scale':.88}})
        original=deepcopy(f)
        metric=dict(tone=[28,77,93],colorful=95,faces=0,black=1,subject=15,surround=75)
        for genre in ('Action','Landscape','Documentary'):
            ev=dict(genre=genre,metric=metric)
            a,b=[propose(f,ev,k) for k in ('light','contrast')]
            self.assertEqual(a['edit']['crop'],f['edit']['crop'])
            self.assertEqual(b['edit']['crop'],f['edit']['crop'])
            self.assertEqual(b['edit']['set']['Saturation'],-100)
            self.assertNotEqual(a['edit']['set']['Saturation'],-100)
            self.assertEqual(f,original)
            if genre=='Action':
                self.assertEqual(a['edit']['masks'][0]['name'],'Surface glare')
                self.assertLess(a['edit']['masks'][0]['set']['highlights'],0)
        with self.assertRaises(ValueError):propose(f,dict(genre='Other',metric=metric),'light')

    def test_named_detail_requirements(self):
        from field_trials import field_evidence
        for pts in ({},{'a':[.1,.1],'b':[.1,.1],'c':[.2,.2]},{'a':[1,.5],'b':[.1,.1],'c':[.2,.2]}):
            with self.assertRaises(ValueError):field_evidence(None,None,dict(genre='Action',points=pts))
