"""Create a portable edit project from a Sony shoot, without touching the catalog."""
import argparse,json,re,hashlib
from pathlib import Path
from datetime import datetime
from collections import Counter
import tifffile
from PIL import Image,ImageDraw,ImageFont
from contact import preview

def save(path,obj):
    with path.open('x',encoding='utf8') as f:json.dump(obj,f,indent=2)

def group(rows):
    rows.sort(key=lambda r:(r['time'],r['path']))
    used=Counter(r['stem'].lower() for r in rows)
    previous=None
    chapter=burst=0
    for n,r in enumerate(rows,1):
        t=datetime.strptime(r['time'],'%Y:%m:%d %H:%M:%S')
        parent=Path(r['path']).parent
        gap=(t-previous[0]).total_seconds() if previous else None
        if not previous or t.date()!=previous[0].date() or parent!=previous[1] or gap>5400:
            chapter+=1
            gap=None
        if gap is None or gap>3:burst+=1
        previous=t,parent
        r.update(index=n,session=chapter,sequence=burst)
        r['label']=r['stem'] if used[r['stem'].lower()]==1 and re.fullmatch('[a-zA-Z0-9_-]{1,48}',r['stem']) else 'frame-'+r['key'][:16]
    if len(set(r['label'].lower() for r in rows))!=len(rows):raise ValueError('Ambiguous labels')

def intake(root,dest,slug,catalog):
    root=root.resolve(strict=True)
    if not root.is_dir() or dest.resolve().is_relative_to(root):raise ValueError('Use a separate project directory')
    if not re.fullmatch('[a-z0-9-]{1,32}',slug):raise ValueError('Use a short lowercase project slug')
    dest.mkdir(parents=True,exist_ok=False)
    sheets=dest/'contacts'
    sheets.mkdir()
    rows=[];bad=[];ignored=Counter()
    profile=json.loads((Path(__file__).resolve().parents[1]/'editorial-profile.json').read_text(encoding='utf8'))
    save(dest/'profile.json',profile)
    save(dest/'coverage.json',{})
    for p in sorted(root.rglob('*')):
        if not p.is_file():continue
        if p.name.startswith('._'):
            ignored['AppleDouble']+=1
            continue
        if p.suffix.lower()!='.arw':
            ignored[p.suffix.lower() or 'no extension']+=1
            continue
        rel=p.relative_to(root).as_posix()
        try:
            if not p.resolve().is_relative_to(root):raise ValueError('Link outside shoot')
            with tifffile.TiffFile(p) as raw:
                page=raw.pages[0]
                stat=p.stat()
                row=dict(path=rel,stem=p.stem,time=page.tags[306].value,orientation=int(page.tags[274].value),
                         size=stat.st_size,mtime=str(stat.st_mtime_ns//1000000),
                         offset=int(page.dataoffsets[0]),length=int(page.databytecounts[0]))
            datetime.strptime(row['time'],'%Y:%m:%d %H:%M:%S')
            if not 0<row['length']<=min(row['size']-row['offset'],64000000):raise ValueError('Invalid embedded preview bounds')
            with preview(root,row) as im:
                im.thumbnail((336,234))
                row['key']=hashlib.sha256((rel+'|'+row['preview_sha256']).encode()).hexdigest()
                tile=im.convert('RGB')
        except (OSError,ValueError,KeyError,IndexError,TypeError,SyntaxError,Image.DecompressionBombError) as err:
            bad.append(dict(path=rel,error=str(err)))
            continue
        row['tile']=tile
        rows.append(row)
    save(dest/'skipped.json',dict(ignored=ignored,unreadable=bad))
    if not rows:raise ValueError('No readable Sony RAWs. See skipped.json')
    group(rows)
    counts=Counter(r['sequence'] for r in rows)
    seen={}
    cut=[]
    for j,r in enumerate(rows):
        if j%20==0:
            sheet=Image.new('RGB',(1700,1072),'#151919')
            draw=ImageDraw.Draw(sheet)
        x,y=j%5*340,j%20//5*268
        tile=r.pop('tile')
        sheet.paste(tile,(x+(340-tile.width)//2,y+(234-tile.height)//2))
        seq='  burst '+str(r['sequence']) if counts[r['sequence']]>1 else ''
        dup=seen.setdefault(r['preview_sha256'],j+1)
        if dup!=j+1:r['samePreviewAs']=dup
        draw.text((x+6,y+238),f"{j+1:03}   {r['label']}   {r['time'][11:]}{seq}",fill='white',font=ImageFont.load_default(size=14))
        if j%20==19 or j==len(rows)-1:sheet.save(sheets/f'{j//20+1:03}.jpg',quality=94)
        cut.append(dict(key=r['key'],label=r['label'],chapter=r['session'],decision='pending',tags=[],intent='',edit=None))
    manifest=dict(version=1,slug=slug,root=str(root),catalog=str(catalog.resolve()),rows=rows)
    save(dest/'sources.json',manifest)
    fingerprint=hashlib.sha256((dest/'sources.json').read_bytes()).hexdigest()
    save(dest/'cut.json',dict(sources=fingerprint,revision='01',frames=cut))
    print(len(rows),'sources,',len(seen),'distinct previews,',rows[-1]['session'],'sessions,',sum(n>1 for n in counts.values()),'possible bursts,',len(bad),'unreadable')
if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('root',type=Path)
    p.add_argument('dest',type=Path)
    p.add_argument('slug')
    p.add_argument('catalog',type=Path)
    intake(**vars(p.parse_args()))
