"""Controlled creative trials for reviewed photographs."""
from pathlib import Path
from copy import deepcopy
import argparse,hashlib,json,subprocess,sys,re
import numpy as np
from PIL import Image
from creative import measure,strategy
from subjects import Detector
from field_trials import archive,field_evidence,develop
from native_sheets import exports,inspect,crop
from graded_album import checks,read
from shortlist import subset

BASE=Path(__file__).resolve().parents[1]
BRANCHES=('light','contrast')

def edition(p):
    inv=read(p/'sources.json')
    cut=read(p/'cut.json')
    name=inv['slug']+'-'+cut['revision']
    if not re.fullmatch('[a-z0-9-]{1,53}',name):raise ValueError('Bad edition')
    if hashlib.sha256((p/'sources.json').read_bytes()).hexdigest()!=cut['sources']:raise ValueError('Source changed')
    ledger=p/'state'/'release'/name
    if read(ledger/'cut.started')['input']['cut']!=cut:raise ValueError('Changed recipe')
    folder=p/'editions'/name
    rows=exports(folder)
    selected=[f for f in cut['frames'] if f['decision']=='select']
    delivery=read(ledger/'delivery.json')['result']
    for f,r,d in zip(selected,rows,delivery,strict=True):
        if (f['key'],f['label'],int(r['Lightroom ID']),r['SHA256'])!=(d['key'],d['source'],d['copy'],d['hash']) or r['Original stem']!=f['label']:
            raise ValueError('Delivery mismatch')
    return folder,selected,rows

def evidence(im,detector):
    detections=detector.detect(im)
    metric=measure(im,detections)
    if strategy(metric)['role']!='Portrait' or metric['faces']!=1 or metric['people']>1:
        raise ValueError('Requires a single clear portrait')
    eyes=next(e for n,s,b,e in detections if n=='Face' and s>=.8)
    eyes=sorted(eyes,key=lambda p:p[0])
    if np.linalg.norm((eyes[0]-eyes[1])*im.size)<160:raise ValueError('Eyes too close for separate measurements')
    return dict(metric=metric,eyes=[list(map(float,p)) for p in eyes],levels=eye_levels(im,eyes))

def eye_levels(im,eyes):
    return [round(float(np.median(np.asarray(crop(im,pt,224,160).convert('L')))),1) for pt in eyes]

def propose(frame,ev,branch):
    if branch not in BRANCHES:raise ValueError('Unknown branch')
    if 'looks' in ev:
        from directions import develop_look
        return develop_look(frame,ev,branch)
    if "genre" in ev:return develop(frame,ev,branch)
    f=deepcopy(frame)
    edit=f['edit']
    settings=edit['set']
    mono=ev['metric']['colorful']<2
    if mono!=(settings.get('Saturation')==-100):raise ValueError('Check monochrome treatment')
    mask=edit.setdefault('masks',[])
    if any(m['kind']=='iris' for m in mask):raise ValueError('Existing eye mask needs review')
    lift=round(min(.34,max(.09,(105-min(ev['levels']))*.006)),2)
    mask.append(dict(kind='iris',name='Iris light',set=dict(exposure=lift,shadows=14,texture=7)))
    # Preserve the parent crop, retouching and sharpening. Vary tone and color only.
    def adjust(k,delta):
        settings[k]=int(np.clip(settings.get(k,0)+delta,-100,100))
    if branch=='light':
        f['intent']='Open the shaded eye and dark fabric without flattening the sunlit cheek.'
        adjust('Shadows2012',12 if ev['metric']['black']>5 else 8)
        adjust('Blacks2012',9 if ev['metric']['black']>5 else 5)
        adjust('Highlights2012',-9)
        if not mono:
            adjust('HueAdjustmentBlue',15)
            adjust('SaturationAdjustmentBlue',-9)
            adjust('LuminanceAdjustmentBlue',8)
            adjust('SaturationAdjustmentOrange',-6)
    elif mono:
        f['intent']='Return to color. Contrast warm skin with a cool blue sky and preserve the expression.'
        settings.update(Saturation=-8,Vibrance=9,Contrast2012=17,Temperature=5080,
          HueAdjustmentBlue=-5,SaturationAdjustmentBlue=-18,LuminanceAdjustmentBlue=-32,
          SaturationAdjustmentOrange=-24,SplitToningShadowHue=212,SplitToningShadowSaturation=11,
          SplitToningHighlightHue=36,SplitToningHighlightSaturation=7)
        adjust('Blacks2012',7)
    else:
        f['intent']='Sculpt the face in monochrome. Keep the shadow eye readable against a darkened sky.'
        settings.update(Saturation=-100,Contrast2012=31,Shadows2012=66,Blacks2012=-15,
          LuminanceAdjustmentBlue=-46,LuminanceAdjustmentOrange=6,
          ToneCurvePV2012=[0,6,54,40,124,132,202,218,255,249])
        for k in list(settings):
            if k.startswith('SplitToning'):del settings[k]
    return f

def baseline(source,brief=None):
    if brief and 'edition' in read(brief):return archive(source,brief)
    folder,frames,rows=edition(source)
    return folder,frames,rows,checks(rows,read(folder/'review'/'review.json'))

def reference(spec):
    brief=Path(spec['brief']) if spec.get('brief') else None
    if brief and hashlib.sha256(brief.read_bytes()).hexdigest()!=spec['briefHash']:raise ValueError('Brief changed')
    return baseline(Path(spec['source']),brief)

def plan(source,dest,slug,labels,brief=None,creative=False):
    if not re.fullmatch('[a-z0-9-]{1,22}',slug):raise ValueError('Invalid trial name')
    folder,frames,rows,grades=baseline(source,brief)
    studies=read(brief)['studies'] if brief else {}
    if brief and not labels:labels=list(studies)
    if not labels or len(set(labels))!=len(labels):raise ValueError('Choose distinct sources')
    if not set(labels)<={f['label'] for f in frames}:raise ValueError('Source missing from the reviewed edition')
    detector=Detector()
    chosen=[]
    for label in labels:
        f,r=next((f,r) for f,r in zip(frames,rows) if f['label']==label)
        g=grades[int(r['Lightroom ID'])]
        if g['grade']=='Reserve' or 'F' in g['limits']:raise ValueError('Resolve technical limits first')
        with inspect(r,folder) as im:
            if creative:
                from directions import evaluate
                ev=evaluate(im,detector,studies.get(label,{}).get('genre'),g)
            else:ev=field_evidence(im,detector,studies[label]) if brief else evidence(im,detector)
        chosen.append(dict(base=f,review=g,evidence=ev))
    recipes={b:[propose(x['base'],x['evidence'],b) for x in chosen] for b in BRANCHES}
    dest.mkdir(parents=True,exist_ok=False)
    for b in BRANCHES:subset(source,dest/b,slug+'-'+b,recipes[b])
    (dest/'trial.json').write_text(json.dumps(dict(source=str(source.resolve()),slug=slug,chosen=chosen,brief=str(brief.resolve()) if brief else None,briefHash=hashlib.sha256(brief.read_bytes()).hexdigest() if brief else None),indent=2),encoding='utf8')

def stage(dest,mode):
    spec=read(dest/'trial.json')
    folder,frames,rows,reviews=reference(spec)
    for x in spec['chosen']:
        key=x['base']['key']
        f,row=next((a,b) for a,b in zip(frames,rows) if a['key']==key)
        if f!=x['base'] or reviews[int(row['Lightroom ID'])]!=x['review']:
            raise ValueError('Baseline changed before trial')
        with inspect(row,folder):pass
    for branch in BRANCHES:
        p=dest/branch
        expected=[propose(x['base'],x['evidence'],branch) for x in spec['chosen']]
        if read(p/'cut.json')['frames']!=expected:raise ValueError('Trial recipe changed')
        if read(p/'cut.json')['revision']!='01' or read(p/'sources.json')['slug']!=spec['slug']+'-'+branch:
            raise ValueError('Unexpected project or revision')
    for branch in BRANCHES:
        p=dest/branch
        subprocess.run(['node','studio.mjs','project',str(p.resolve()),mode],cwd=BASE,check=True)
        if mode=='export':
            name=spec['slug']+'-'+branch+'-01'
            if not (p/'editions'/name/'Index.csv').exists():
                subprocess.run([sys.executable,str(BASE/'scripts/project.py'),str(p.resolve()),'prepare'],check=True)
            edition(p)

def report(dest):
    from detail import sample,hints
    from urllib.parse import quote
    import os
    spec=read(dest/'trial.json')
    versions={'base':reference(spec)[:3],**{b:edition(dest/b) for b in BRANCHES}}
    output=[]
    detector=Detector()
    for x in spec['chosen']:
        f=x['base']
        ev=x['evidence']
        # Fix sample coordinates across versions, even if detection drifts after grading.
        pts=list(ev['marks'].values()) if 'marks' in ev else list(ev['eyes'])
        for pt in x['review']['regions']:
            if all(np.linalg.norm(np.subtract(pt,q))>.025 for q in pts):pts.append(pt)
        frames=[]
        for branch,(folder,recipes,rows) in versions.items():
            current,r=next((c,r) for c,r in zip(recipes,rows) if c['key']==f['key'])
            expected=f if branch=='base' else propose(f,ev,branch)
            if current!=expected:raise ValueError('Recipe changed')
            if branch=='base' and (x['review']['sha256']!=r['SHA256'] or int(r['Lightroom ID'])!=x['review']['copy']):
                raise ValueError('Baseline changed')
            with inspect(r,folder) as im:
                if frames and im.size!=tuple(frames[0]['size']):raise ValueError('Changed crop')
                if 'genre' in ev:
                    m=measure(im,detector.detect(im))
                    levels=[]
                else:
                    cur=evidence(im,detector)
                    if np.max(abs(np.array(cur['eyes'])-ev['eyes']))>.025:raise ValueError('Check eye registration')
                    m=cur['metric']
                    levels=eye_levels(im,ev['eyes'])
                regions=[hints(sample(im,pt)) for pt in pts]
                path=(folder/r['File']).resolve()
                try:url=quote(Path(os.path.relpath(path,dest)).as_posix())
                except ValueError:url=path.as_uri()
                look=ev['looks'][BRANCHES.index(branch)] if 'looks' in ev and branch!='base' else ''
                frames.append(dict(branch=branch,look=look,copy=int(r['Lightroom ID']),sha=r['SHA256'],url=url,
                   size=list(im.size),intent=current['intent'],eyes=levels,flags=regions,
                   black=m['black'],white=m['white'],mono=m['colorful']<2))
        if len({r['copy'] for r in frames})!=3 or len({r['sha'] for r in frames})!=3:raise ValueError('Duplicate trial output')
        output.append(dict(name=f['label'],frames=frames,points=pts,genre=ev.get('genre','Portrait'),marks=list(ev.get('marks',{}))))
    return output

def render(dest,items,name):
    html=Path(__file__).with_name('trials.html').read_text(encoding='utf8')
    with (dest/name).open('x',encoding='utf8') as out:
        out.write(html.replace('/*DATA*/',json.dumps(items).replace('<',r'\u003c')))

def verify_decisions(items,decisions):
    if {x['name'] for x in items}!=set(decisions):raise ValueError('Missing decision')
    for item in items:
        review=decisions[item['name']]
        hashes={f['branch']:f['sha'] for f in item['frames']}
        if review['hashes']!=hashes:raise ValueError('Review refers to other renders')
        if review['winner'] not in hashes or not review['reason'].strip():raise ValueError('Choose and explain')
        if any(not review['notes'].get(k,'').strip() for k in hashes):raise ValueError('Review each version')
        item['review']=review


def link_reframes(dest,items):
    """Keep alternate crops separate from registered pixel comparisons."""
    spec=read(dest/'trial.json')
    keys={x['base']['label']:x['base']['key'] for x in spec['chosen']}
    for item in items:
        ref=item['review'].get('reframe')
        if not ref:continue
        root,frames,rows=edition((dest/ref['project']).resolve())
        notes=checks(rows,read(root/'review/review.json'))
        frame,row=next((f,r) for f,r in zip(frames,rows,strict=True) if f['key']==keys[item['name']])
        note=notes[int(row['Lightroom ID'])]
        if note['grade']=='Reserve' or note['sha256']!=ref['sha256'] or frame['label']!=item['name']:
            raise ValueError('Reframe review mismatch')
        with inspect(row,root):pass
        item['reframe']=(root/row['File']).resolve().as_uri()
        item['cropCopy']=note['copy']

def package(dest,items):
    """Copy only the reviewed JPEG bytes into a new, self-contained selection."""
    import csv,os,tempfile
    from urllib.parse import urlparse
    from urllib.request import url2pathname
    target=dest/'Selected'
    if target.exists():raise FileExistsError(target)
    with tempfile.TemporaryDirectory(dir=dest) as tmp:
        staging=Path(tmp)/'Selected'
        staging.mkdir()
        with (staging/'Index.csv').open('x',encoding='utf-8-sig',newline='') as out:
            writer=csv.writer(out)
            writer.writerow(['File','Original stem','Lightroom ID','SHA256','Genre','Choice','Reason'])
            for i,item in enumerate(items,1):
                review=item['review']
                f=next(x for x in item['frames'] if x['branch']==review['winner'])
                if review.get('preferReframe'):
                    f=dict(url=item['reframe'],sha=review['reframe']['sha256'],copy=item['cropCopy'],branch='reframe')
                url=urlparse(f['url'])
                path=Path(url2pathname(url.path)) if url.scheme=='file' else dest/url2pathname(url.path)
                data=path.read_bytes()
                if hashlib.sha256(data).hexdigest()!=f['sha']:raise ValueError('Changed selection')
                label=item['name']
                if Path(label).name!=label:raise ValueError('Invalid label')
                name=f'{i:03} {label}.jpg'
                (staging/name).write_bytes(data)
                writer.writerow([name,label,f['copy'],f['sha'],item['genre'],f['branch'],review['reason']])
        os.rename(staging,target)

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['run','plan','check','develop','export','compare','finish','package'])
    parser.add_argument('dest',type=Path)
    parser.add_argument('--source',type=Path)
    parser.add_argument('--slug')
    parser.add_argument('--labels',nargs='+')
    parser.add_argument('--brief',type=Path)
    parser.add_argument('--creative',action='store_true')
    args=parser.parse_args()
    dest=args.dest
    if args.action in ('plan','run'):
        if not (args.source and args.slug and (args.labels or args.brief)):parser.error('Supply source, slug and labels')
        plan(args.source,dest,args.slug,args.labels,args.brief,args.creative)
        if args.action=='plan':return
        for mode in ('develop','export'):stage(dest,mode)
    if args.action in ['check','develop','export']:return stage(dest,args.action)
    items=report(dest)
    if args.action in ('compare','run'):
        template={x['name']:dict(winner='',reason='',notes={f['branch']:'' for f in x['frames']},
                  hashes={f['branch']:f['sha'] for f in x['frames']}) for x in items}
        with (dest/'decisions.json').open('x',encoding='utf8') as out:json.dump(template,out,indent=2)
        render(dest,items,'Compare.html')
    else:
        verify_decisions(items,read(dest/'decisions.json'))
        link_reframes(dest,items)
        if args.action=='package':return package(dest,items)
        render(dest,items,'Results.html')

if __name__=='__main__':main()
