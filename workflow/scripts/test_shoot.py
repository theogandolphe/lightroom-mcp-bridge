"""Take an invented shoot through intake and scan. The ARW files are small TIFFs around drawn JPEGs."""
import io,json,struct,unittest
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
import numpy as np
from PIL import Image,ImageDraw
import scout
from intake import intake


def drawing(n):
    im=Image.new('RGB',(1200,800),(70+10*n,120,180))
    d=ImageDraw.Draw(im)
    d.rectangle((0,520,1200,800),fill=(20,60,80))
    d.rectangle((480+20*n,240,600+20*n,600),fill=(40,40,50))
    out=io.BytesIO()
    im.save(out,'JPEG',quality=92)
    return out.getvalue(),im.size


def write_arw(path,jpeg,size,when):
    """The few tags the scripts read: date, orientation, place of the preview, shutter speed, ISO, focal length."""
    def table(rows):
        return struct.pack('<H',len(rows))+b''.join(struct.pack('<HHII',*r) for r in rows)+bytes(4)
    start=8+2+12*10+4
    date=when.encode()+b'\0'
    ratios=struct.pack('<IIII',1,500,85,1)
    exif_at=start+len(date)+len(ratios)
    exif=table([(33434,5,1,start+len(date)),(34855,3,1,200),(37386,5,1,start+len(date)+8)])
    image_at=exif_at+len(exif)
    main=table([(256,4,1,size[0]),(257,4,1,size[1]),(259,3,1,6),(262,3,1,6),(273,4,1,image_at),(274,3,1,1),
                (278,4,1,size[1]),(279,4,1,len(jpeg)),(306,2,len(date),start),(34665,4,1,exif_at)])
    path.write_bytes(struct.pack('<2sHI',b'II',42,8)+main+date+ratios+exif+jpeg)


class OnePerson:
    def detect(self,im):return [('Person',.9,np.array([.4,.3,.5,.75]),None)]


class ShootTests(unittest.TestCase):
    def test_intake_and_scan(self):
        with TemporaryDirectory() as d, redirect_stdout(io.StringIO()):
            root,folder=Path(d)/'raw',Path(d)/'trip'
            root.mkdir()
            for n,second in enumerate((0,1,30)):
                write_arw(root/f'DSC0000{n+1}.ARW',*drawing(n),f'2026:01:02 10:00:{second:02}')
            (root/'broken.ARW').write_bytes(b'not a raw file')
            (root/'notes.txt').write_text('ignored')
            before={p.name:p.read_bytes() for p in root.iterdir()}
            intake(root,folder,'trip',Path(d)/'Invented.lrcat')
            skipped=json.loads((folder/'skipped.json').read_text())
            self.assertEqual([x['path'] for x in skipped['unreadable']],['broken.ARW'])
            rows=json.loads((folder/'sources.json').read_text())['rows']
            self.assertEqual([r['sequence'] for r in rows],[1,1,2])
            note=dict(title='Best of the burst',keys=[r['key'] for r in rows[:2]],choices=['DSC00002'],reason='Open stride.')
            (folder/'sequences.json').write_text(json.dumps([note]))
            with patch('scout.Detector',OnePerson):
                scout.build(folder,scout.scan(folder),{})
            review=scout.read(folder/'scout/review.json')
            self.assertEqual([(x['label'],x['genre'],x['meta']['iso']) for x in review],
                             [(f'DSC0000{n}','Documentary',200) for n in (1,2,3)])
            titles=[m['title'] for m in scout.read(folder/'scout/moments.json')]
            self.assertEqual(titles,['Best of the burst'])
            for page in ('Review.html','Moments.html','Plan.html'):self.assertTrue((folder/'scout'/page).is_file())
            self.assertEqual({p.name:p.read_bytes() for p in root.iterdir()},before)
            write_arw(root/'DSC00001.ARW',*drawing(5),'2026:01:02 10:00:00')
            with patch('scout.Detector',OnePerson),self.assertRaisesRegex(ValueError,'Source changed|Preview changed'):
                scout.scan(folder)


if __name__=='__main__':unittest.main()
