"""Build a local framing workspace for indexed Lightroom exports."""
import json,os,sys
from urllib.parse import quote
from pathlib import Path
from PIL import Image
from composition import Detector,analyze,direction,options
from native_sheets import exports,inspect

def data(folder,inventory=None,comparisons=None):
    album=json.loads(inventory.read_bytes()) if inventory else None
    sources={r['label']:r for r in album['rows']} if album else {}
    studies=json.loads(comparisons.read_bytes()) if comparisons else {}
    detector=Detector()
    items=[]
    for row in exports(folder):
        name=row['Original stem']
        with inspect(row,folder) as im:frame=analyze(im,detector)
        frames=[dict(frame,title='Selects',path=str((folder/row['File']).resolve()))]
        src=sources.get(name)
        movement=None
        if src and any(x['label']=='Board' for x in frame['boxes']):
            movement=direction(album,src['key'],detector)
        if name in studies:
            for title,path in studies[name].items():
                path=(comparisons.parent/path).resolve()
                with Image.open(path) as im:
                    frames.append(dict(analyze(im,detector),title=title,path=str(path)))
        items.append(dict(name=name,frames=frames,motion=movement))
    return items

def render(items,dest):
    if not items:raise ValueError('Empty edition')
    for item in items:
        for frame in item['frames']:
            options(frame)
            if 'path' in frame:
                p=Path(frame.pop('path'))
                try:frame['url']=quote(Path(os.path.relpath(p,dest.parent)).as_posix())
                except ValueError:frame['url']=p.as_uri()
    template=Path(__file__).with_name('composition.html').read_text(encoding='utf8')
    with dest.open('x',encoding='utf8') as out:
        out.write(template.replace('/*FRAMES*/',json.dumps(items).replace('<',r'\u003c')))

if __name__=='__main__':
    folder,dest,*extras=map(Path,sys.argv[1:])
    render(data(folder,*extras),dest)
