"""Prepare a review from a fresh Lightroom export index. No catalog writes."""
import argparse,json
from pathlib import Path
from native_sheets import exports,inspect,sheets
from graded_album import checks,read
from PIL import Image,ImageDraw

def prepare(folder,dest,profile):
    rows=exports(folder)
    if (not rows or len(set(r['Original stem'] for r in rows))!=len(rows)
        or len(set(int(r['Lightroom ID']) for r in rows))!=len(rows)):
        raise ValueError('Supply one indexed Selects export per source with a unique Lightroom ID')
    dest.mkdir(parents=True,exist_ok=False)
    brief=['# '+folder.name,'',*profile['direction'],'']
    for topic,lines in profile['checks'].items():
        brief+=['## '+topic.title(),'']+['- '+s for s in lines]+['']
    brief+=['## Prior feedback',profile['scope'],'']+['- '+ ' · '.join(r) for r in profile['feedback']]
    (dest/'brief.md').write_text('\n'.join(brief),encoding='utf8')
    work=[]
    for j,r in enumerate(rows):
        if j%16==0:
            page=Image.new('RGB',(1200,960),'#171919')
            draw=ImageDraw.Draw(page)
        with inspect(r,folder) as im:
            if im.getexif().get(274,1)!=1:raise ValueError('Supply upright Lightroom exports')
            im.thumbnail((288,204))
            x,y=j%4*300,j%16//4*240
            page.paste(im,(x+(300-im.width)//2,y+(204-im.height)//2))
            draw.text((x+6,y+210),str(j+1)+'  '+r['Original stem'],fill='white')
        if j%16==15 or j==len(rows)-1:
            page.save(dest/f'overview-{j//16+1:03}.jpg',quality=95)
        work.append(dict(copy=int(r['Lightroom ID']),source=r['Original stem'],sha256=r['SHA256'],regions=[],grade=None,limits='',reason=''))
    (dest/'review.json').write_text(json.dumps(work,indent=2),encoding='utf8')

def run(action,folder,dest):
    if action=='prepare':
        prepare(folder,dest,read(Path(__file__).resolve().parents[1]/'editorial-profile.json'))
        return
    notes=read(dest/'review.json')
    rows=exports(folder)
    if action=='sheets':
        targets={r['source']:r['regions'] for r in notes}
        if len(notes)!=len(rows) or any(len(pts)<3 for pts in targets.values()):raise ValueError('Mark three regions per frame')
        for r,x in zip(rows,notes):
            if (r['Original stem'],r['SHA256'],int(r['Lightroom ID']))!=(x['source'],x['sha256'],x['copy']):raise ValueError('Source changed')
        sheets(folder,targets,dest/'native')
    else:
        checks(rows,notes)
        for r in rows:
            with inspect(r,folder):pass
        print('Verified',len(rows),'reviewed exports')

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['prepare','sheets','verify'])
    parser.add_argument('folder',type=Path)
    parser.add_argument('dest',type=Path)
    run(**vars(parser.parse_args()))
