"""Local report for an indexed JPEG delivery and its review coordinates."""
import json, sys, os
from pathlib import Path
from urllib.parse import quote
from detail import scan, hints, repeated, sample
from native_sheets import exports, inspect

def build(folder,review,dest,targets=None,records=None,proposals=None):
    if records is None:records=scan(folder,review)
    extra={x['copy']:x for x in json.loads(targets.read_bytes())} if targets else {}
    decisions={r['copy']:r for r in json.loads(review.read_bytes())} if review else {
        r['copy']:dict(**r,grade=None,reason='Awaiting visual review',limits='') for r in records}
    items=[]
    for row,r in zip(exports(folder),records,strict=True):
        decision=decisions[r['copy']]
        if (int(row['Lightroom ID'])!=r['copy'] or r['sha256']!=row['SHA256'] or
            decision['sha256']!=r['sha256'] or (proposals is None and r['regions']!=decision['regions']) or
            r['source']!=row['Original stem'] or r['source']!=decision['source']):
            raise ValueError('Stale measurements')
        path=(folder/row['File']).resolve()
        if not path.is_relative_to(folder.resolve()):raise ValueError('Invalid JPEG location')
        url=quote(Path(os.path.relpath(path,dest.parent)).as_posix())
        width,height=int(row['Width']),int(row['Height'])
        samples=[]
        points=[('',p,s) for p,s in zip(r['regions'],r['samples'],strict=True)]
        note=''
        if proposals is not None:
            points=[(q[0],p,s) for q,(_,p,s) in zip(proposals[r['copy']],points,strict=True)]
            note=('Automatic locations only. Confirm the subject in each crop.' if points else
                  'No reliable subject proposal. Inspect this frame manually.')
            if points and not any(name.startswith('Face') for name,_,_ in points):
                note='No face located. Check faces manually if visible. Body and board positions are estimates.'
        if r['copy'] in extra:
            more=extra.pop(r['copy'])
            if more['source']!=r['source'] or more['sha256']!=r['sha256']:raise ValueError('Wrong additional target')
            note=more.get('note','')
            with inspect(row,folder) as im:
                for name,x,y in more['points']:points.append((name,(x,y),sample(im,(x,y))))
        for label,point,s in points:
            a=max(0,min(round(point[0]*width)-112,width-224))
            b=max(0,min(round(point[1]*height)-80,height-160))
            samples.append(dict(x=a,y=b,hints=hints(s),label=label))
        items.append(dict(name=r['source'],grade=decision['grade'],reason=decision['reason'],url=url,note=note,copy=r['copy'],
                          auto=proposals is not None,
                          flags=repeated([s for _,_,s in points]),samples=samples,width=width,height=height))
    if not items or extra:raise ValueError('Check export coverage')
    for flag,code in [('Focus','F'),('Grain','N')]:
        known={x['name'] for x in items if code in decisions[x['copy']]['limits']}
        found={x['name'] for x in items if flag in x['flags']}
        print(flag,len(found),'flagged,',len(found&known),'of',len(known),'previously noted,',
              sum(x['name'] in found and x['grade']=='Strong' for x in items),'Strong')
    tpl=Path(__file__).with_name('detail.html').read_text(encoding='utf8')
    with dest.open('x',encoding='utf8') as out:
        out.write(tpl.replace('/*FRAMES*/',json.dumps(items).replace('<',r'\u003c')))
    return items

if __name__=='__main__':
    build(*map(Path,sys.argv[1:]))
