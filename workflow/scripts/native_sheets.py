"""Inspect delivered JPEGs at one source pixel per sheet pixel. Never modify exports."""
from pathlib import Path
import csv,json,hashlib,sys
from PIL import Image,ImageDraw

def exports(folder):
    with (folder/'Index.csv').open(encoding='utf-8-sig') as f:
        return [r for r in csv.DictReader(f) if Path(r['File']).parts[0]=='Selects']

def inspect(row,folder):
    path=(folder/row['File']).resolve()
    if not path.is_relative_to(folder.resolve()):raise ValueError('Export outside album')
    if hashlib.sha256(path.read_bytes()).hexdigest()!=row['SHA256']:raise ValueError('Changed export '+str(path))
    im=Image.open(path)
    im.load()
    if im.size!=(int(row['Width']),int(row['Height'])) or im.mode!='RGB':
        im.close()
        raise ValueError('Unexpected dimensions or colour mode')
    return im

def crop(im,point,w=164,h=118):
    x,y=point
    if not (0<x<1 and 0<y<1):raise ValueError('Invalid point')
    a=max(0,min(round(x*im.width)-w//2,im.width-w))
    b=max(0,min(round(y*im.height)-h//2,im.height-h))
    return im.crop((a,b,a+w,b+h))

def sheets(folder,targets,dest):
    dest.mkdir(parents=True,exist_ok=True)
    rows=exports(folder)
    if not rows or len(rows)!=len(targets):raise ValueError('Missing targets')
    for j,r in enumerate(rows):
        if j%16==0:
            page=Image.new('RGB',(1000,1104),'#191919')
            draw=ImageDraw.Draw(page)
        t=targets[r['Original stem']]
        if len(t)<3:raise ValueError('Missing targets')
        with inspect(r,folder) as im:
            x,y=j%2*500,j%16//2*138
            for i,p in enumerate(t[:3]):
                page.paste(crop(im,p),(x+i*166,y))
            draw.text((x,y+119),str(j+1)+' '+r['Original stem'],fill='white')
        if j%16==15 or j==len(rows)-1:
            page.save(dest/f'{j//16}.png',compress_level=1)
if __name__=='__main__':
    sheets(Path(sys.argv[1]),json.loads(Path(sys.argv[2]).read_text()),Path(sys.argv[3]))

