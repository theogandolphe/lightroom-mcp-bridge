"""Read the largest embedded camera JPEG for local detail checks."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import hashlib,json,sys
import numpy as np
from PIL import Image
import tifffile
from composition import cv2
from detail import sample


def anchors(x):
    points=[]
    for t in x['targets']:
        kind=t['kind']
        if kind=='Person':
            a,b,c,d=t['box']
            for name,f in [('Head',.13),('Torso',.38),('Lower body',.76)]:
                points.append((name,[(a+c)/2,b+(d-b)*f]))
        else:points.append((kind,t['point']))
    return points[:24]


def inspect(root,r,x):
    path=(root/r['path']).resolve()
    if not path.is_relative_to(root):raise ValueError('Outside shoot')
    stat=path.stat()
    if stat.st_size!=r['size'] or str(stat.st_mtime_ns//1000000)!=r['mtime']:raise ValueError('Source changed')
    with path.open('rb') as fp:
        fp.seek(r['offset'])
        if hashlib.sha256(fp.read(r['length'])).hexdigest()!=r['preview_sha256']:raise ValueError('Preview changed')
        fp.seek(0)
        with tifffile.TiffFile(fp) as tif:
            pages=[p for p in tif.pages if p.compression.name in ('JPEG','OJPEG') and len(p.dataoffsets)==1]
            page=max(pages,key=lambda p:p.imagewidth*p.imagelength,default=None)
            if page is None or page.imagewidth*page.imagelength<8000000:return None
            fp.seek(page.dataoffsets[0])
            data=fp.read(page.databytecounts[0])
            y=cv2.imdecode(np.frombuffer(data,np.uint8),cv2.IMREAD_GRAYSCALE|cv2.IMREAD_IGNORE_ORIENTATION)
            if y is None or y.shape!=(page.imagelength,page.imagewidth):return None
    im=Image.fromarray(np.rot90(y,{1:0,3:2,6:3,8:1}[r['orientation']]))
    return dict(key=r['key'],size=im.size,sha256=hashlib.sha256(data).hexdigest(),
                points=[dict(kind=k,point=p,**sample(im,p)) for k,p in anchors(x)])


def scan(folder,album,items):
    root=Path(album['root']).resolve(strict=True)
    dest=folder/'scout'/'camera-v1'
    dest.mkdir(parents=True,exist_ok=True)
    def process(pair):
        r,x=pair
        key=hashlib.sha256((r['path']+'|'+r['preview_sha256']).encode()).hexdigest()
        if key!=r['key'] or key!=x['key']:raise ValueError('Wrong source')
        out=dest/(key+'.json')
        if out.exists():return
        result=inspect(root,r,x)
        tmp=out.with_suffix('.tmp')
        tmp.write_text(json.dumps(result))
        tmp.replace(out)
    with ThreadPoolExecutor(3) as pool:
        for i,_ in enumerate(pool.map(process,zip(album['rows'],items,strict=True))):
            if i%50==0:print(i+1,flush=True)


if __name__=='__main__':
    folder=Path(sys.argv[1])
    scan(folder,json.loads((folder/'sources.json').read_bytes()),json.loads((folder/'scout/review.json').read_bytes()))
