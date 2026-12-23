"""Inspect layered Photoshop work against the delivered Lightroom JPEG."""
import argparse,json,hashlib
from pathlib import Path
import numpy as np
from PIL import Image


def read(p):
    return json.loads(p.read_bytes())


def checked(item):
    p=Path(item['path'])
    with p.open('rb') as stream:
        if hashlib.file_digest(stream,'sha256').hexdigest()!=item['hash']:raise ValueError('File changed '+p.name)
    return p


def compare(folder,label,revision):
    run=read(folder/'sources.json')['slug']+'-'+read(folder/'cut.json')['revision']
    ledger=folder/'state/release'/run
    root=ledger/('finish-'+revision+'-'+label)
    src=next(x for x in read(ledger/'delivery.json')['result'] if x['source']==label)
    spec=read(root/'layers.started')['input']['spec']
    master=read(root/'layers.json')['result']
    final=read(root/'proof.json')['result']
    if (spec['sha256'],spec['copy'],spec['revision'])!=(src['hash'],src['copy'],revision):raise ValueError('Wrong source')
    psd=checked(master)
    paths=[checked(row) for row in (src,final)]
    areas=[]
    for path in paths:
        with Image.open(path) as im:
            if im.size!=(master['width'],master['height']):raise ValueError('Check crop')
            values={}
            for kind in ('light','spots'):
                for name,x,y,w,h,*params in spec.get(kind,[]):
                    bounds=(round(x*im.width),round(y*im.height),round((x+w)*im.width),round((y+h)*im.height))
                    g=np.asarray(im.crop(bounds).convert('L'),dtype=np.float32)
                    v,u=np.ogrid[-1:1:complex(len(g)),-1:1:complex(g.shape[1])]
                    radius=u*u+v*v
                    if kind=='light':values[name]=float(g[radius<.45].mean())
                    else:values[name]=float(g[(radius>.65)&(radius<1)].mean()-g[radius<.26].mean())
            areas.append(values)
    audit={}
    for kind in ('light','spots'):
        for name,x,y,w,h,*params in spec.get(kind,[]):
            a,b=[row[name] for row in areas]
            ok=(b-a)*np.sign(params[0])>.5 if params else abs(b)<abs(a)
            audit[name]=dict(before=round(a,2),after=round(b,2),point=[x+w/2,y+h/2],inspect=not bool(ok))
    return dict(source=label,copy=final['id'],psd=psd.resolve().as_uri(),width=master['width'],height=master['height'],
                previous=paths[0].resolve().as_uri(),file=paths[1].resolve().as_uri(),sha256=final['hash'],
                layers=sum(l['depth']==1 for l in master['layers']),audit=audit)


def publish(dest,entries):
    rows=[]
    for item in entries:
        row=compare(Path(item['folder']),item['label'],item['revision'])
        if item['sha256']!=row['sha256']:raise ValueError('Review does not match JPEG')
        row.update(title=item['title'],note=item['note'])
        rows.append(row)
    template=Path(__file__).with_name('finish_review.html').read_text(encoding='utf8')
    dest.mkdir(parents=True,exist_ok=False)
    payload=json.dumps(rows).replace('<',r'\u003c')
    (dest/'review.json').write_text(payload,encoding='utf8')
    (dest/'Album.html').write_text(template.replace('/*DATA*/',payload),encoding='utf8')


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('review',type=Path)
    parser.add_argument('dest',type=Path)
    args=parser.parse_args()
    publish(args.dest,read(args.review))
