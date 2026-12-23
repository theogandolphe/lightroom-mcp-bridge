from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase,main
from PIL import Image
from review_album import run,read
from graded_album import digest
import csv,json

class Review(TestCase):
    def test_workflow(self):
        with TemporaryDirectory() as d:
            root=Path(d)
            src=root/'Selects'
            src.mkdir()
            photo=src/'test.jpg'
            Image.new('RGB',(480,320),'green').save(photo)
            with (root/'Index.csv').open('w',newline='') as fp:
                csv.writer(fp).writerows([['File','Original stem','Lightroom ID','Width','Height','SHA256'],['Selects/test.jpg','test',3,480,320,digest(photo.read_bytes())]])
            output=root/'review'
            run('prepare',root,output)
            brief=(output/'brief.md').read_text(encoding='utf8')
            profile=read(Path(__file__).resolve().parents[1]/'editorial-profile.json')
            for text in (profile['scope'],*profile['direction'],*profile['checks']['action']):self.assertIn(text,brief)
            with self.assertRaises(FileExistsError):run('prepare',root,output)
            with self.assertRaises(ValueError):run('verify',root,output)
            work=output/'review.json'
            items=read(work)
            items[0].update(regions=[[.2,.3],[.4,.5],[.6,.7]],grade='Reserve',limits='F',reason='No distinct subject.')
            work.write_text(json.dumps(items))
            run('sheets',root,output)
            self.assertTrue((output/'native/0.png').exists())
            run('verify',root,output)
            items[0]['grade']='Strong'
            work.write_text(json.dumps(items))
            with self.assertRaises(ValueError):run('verify',root,output)
            items[0]['limits']=''
            work.write_text(json.dumps(items))
            photo.write_bytes(b'changed')
            with self.assertRaises(ValueError):run('verify',root,output)
if __name__=='__main__':main()
