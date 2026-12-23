import unittest, json, hashlib, tempfile
from pathlib import Path
from desk import Shoot, detail_box

class DeskTests(unittest.TestCase):
    def test_detail(self):
        self.assertEqual(detail_box((1000,800),(300,200),(.5,.5)),(350,300,650,500))
        self.assertEqual(detail_box((1000,150),(300,200),(1,0)),(700,0,1000,150))

    def test_independent_marks(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)
            frame=dict(key='one',label='frame',decision='pending')
            source=json.dumps(dict(slug='trip',rows=[frame])).encode()
            (path/'sources.json').write_bytes(source)
            cut=json.dumps(dict(sources=hashlib.sha256(source).hexdigest(),revision='01',frames=[frame]))
            (path/'cut.json').write_text(cut)
            a,b=Shoot(path),Shoot(path)
            a.mark('one','Check focus')
            self.assertEqual(Shoot(path).marks,{'one':'Check focus'})
            with self.assertRaises(ValueError):b.mark('one','Keep')
            a.mark('one','Unmarked')
            self.assertFalse(Shoot(path).marks)
            self.assertEqual((path/'cut.json').read_text(),cut)
