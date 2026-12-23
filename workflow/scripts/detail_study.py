"""Matched Lightroom trials from a completed native review."""
from pathlib import Path
from copy import deepcopy
from statistics import median
import argparse,json,subprocess,sys
from trials import edition
from graded_album import checks,read
from shortlist import subset,save
from native_sheets import inspect
from detail import sample

BASE=Path(__file__).resolve().parents[1]
SHARP=('Sharpness','SharpenRadius','SharpenDetail','SharpenEdgeMasking')


def recipe(frame,note,settings,samples):
    if note['grade']=='Reserve':return [],'Reserve'
    if 'N' not in note['limits']:return [],'No reviewed noise issue'
    if frame['edit'].get('denoise'):return [],'Already enhanced'
    grains=[s['grain'] for s in samples if s['grain'] is not None and s['dark']>=20]
    if len(grains)<2:return [],'Insufficient shadow samples'
    amount=round(min(43,max(24,20+10*median(grains))))
    den=deepcopy(frame)
    e=den['edit']
    e['denoise']=amount
    e['set'].update({k:settings[k] for k in SHARP},LuminanceSmoothing=0)
    den['intent']=f'Compare AI Denoise {amount} with the original reduction. Keep sharpening fixed.'
    if 'F' in note['limits']:return [den],'Focus limit retained'
    resolved=sum(s['edges']>=100 and (s['peak'] or 0)>=.6 and (s['response'] or 0)>=1.65 for s in samples)
    if resolved<2 or settings['Sharpness']>=50:return [den],'No added sharpening'
    sharp=deepcopy(den)
    sharp['edit']['set'].update(Sharpness=min(50,settings['Sharpness']+10),
        SharpenRadius=min(.8,settings['SharpenRadius']),SharpenDetail=min(20,settings['SharpenDetail']),
        SharpenEdgeMasking=max(80,settings['SharpenEdgeMasking']))
    sharp['intent']='Try narrow edge sharpening after denoising. Check hair, lettering and bright rims.'
    return [den,sharp],''


def original(source,label):
    root,frames,rows=edition(source)
    notes=checks(rows,read(root/'review/review.json'))
    frame,row=next((f,r) for f,r in zip(frames,rows,strict=True) if f['label']==label)
    note=notes[int(row['Lightroom ID'])]
    record=read(source/'state/runs'/root.name/(label+'-verified.json'))
    if record['copy']['id']!=note['copy']:raise ValueError('Changed baseline')
    with inspect(row,root) as im:
        samples=[sample(im,p) for p in note['regions']]
        size=im.size
    variants,reason=recipe(frame,note,record['photo']['settings']['detail'],samples)
    return variants,reason,note,(root/row['File']).resolve(),samples,size


def plan(source,label,dest,slug):
    variants,reason,note,*_=original(source,label)
    if not variants:raise ValueError(reason)
    if dest.resolve().is_relative_to(Path(read(source/'sources.json')['root']).resolve()):raise ValueError('Outside RAW folder only')
    for i,f in enumerate(variants,1):
        subset(source,dest if i==1 else dest/'sharp',slug,[f],f'{i:02}')
    save(dest/'detail-study.json',dict(source=str(source.resolve()),label=label,note=note,slug=slug))
    print(label,reason,[v['edit']['denoise'] for v in variants])


def assess(before,after,limits):
    pairs=list(zip(before,after,strict=True))
    noise=[b['grain']/a['grain'] for a,b in pairs if a['grain'] and b['grain'] is not None
           and min(a['dark'],b['dark'])>=20]
    edges=[b['peak']/a['peak'] for a,b in pairs if a['peak'] and b['peak'] and min(a['edges'],b['edges'])>=100]
    flags=[]
    if 'F' in limits:flags.append('Keep the original focus limit.')
    if len(noise)<2 or len(edges)<2:flags.append('Insufficient matched evidence.')
    if edges and min(edges)<.85:flags.append('Check for lost edge detail.')
    if noise and median(noise)>1.1:flags.append('Higher measured grain.')
    elif noise and median(noise)>.9:flags.append('Little change in grain.')
    if edges and max(edges)>1.18:flags.append('Inspect bright edges for halos.')
    return dict(grain=round(100*(median(noise)-1)) if len(noise)>=2 else None,
                edge=round(100*(median(edges)-1)) if len(edges)>=2 else None,
                flags=flags or ['Inspect fine texture before choosing.'])


def run(dest,render=False):
    spec=read(dest/'detail-study.json')
    source=Path(spec['source'])
    label=spec['label']
    variants,reason,note,path,samples,size=original(source,label)
    if note!=spec['note'] or not variants:raise ValueError('Review changed')
    rows=[dict(title='Original edit',url=path.as_uri(),samples=samples,flags=[note['reason']])]
    for i,expected in enumerate(variants,1):
        folder=dest if i==1 else dest/'sharp'
        if read(folder/'cut.json')['frames']!=[expected]:raise ValueError('Changed trial')
        if render:
            for action in ('develop','export'):
                subprocess.run(['node','studio.mjs','project',str(folder.resolve()),action],cwd=BASE,check=True)
            if not (folder/'editions'/(spec['slug']+f'-{i:02}')/'Index.csv').exists():
                subprocess.run([sys.executable,'scripts/project.py',str(folder.resolve()),'prepare'],cwd=BASE,check=True)
        root,frames,entries=edition(folder)
        row,=entries
        if frames!=[expected] or root.name!=spec['slug']+f'-{i:02}':raise ValueError('Wrong trial')
        journal=folder/'state/runs'/root.name
        initial=read(journal/(label+'-denoise.json'))['result']
        retry=journal/(label+'-denoise-retry.json')
        final=read(retry)['result'] if retry.exists() else initial
        if (initial['id']!=int(row['Lightroom ID']) or final['id']!=initial['id'] or
            not final['enhance']['denoise'] or final['enhance']['amount']!=expected['edit']['denoise']
            or final['enhance'].get('needsUpdate')):raise ValueError('Unverified enhancement')
        if i==1 and initial['before']['denoise']:
            rows[0]['flags'].append(f"New copy inherited AI Denoise {initial['before']['amount']}. Treat this as a comparison of noise treatments.")
        with inspect(row,root) as im:
            if im.size!=size:raise ValueError('Different dimensions')
            current=[sample(im,t) for t in note['regions']]
        title='AI Denoise '+str(expected['edit']['denoise'])+(' + edge sharpening' if i==2 else '')
        metrics=assess(samples,current,note['limits'])
        review=read(root/'review/review.json')
        if review and review[0]['grade']:
            result=checks(entries,review)[int(row['Lightroom ID'])]
            metrics['flags'].insert(0,result['reason'])
        rows.append(dict(title=title,url=(root/row['File']).resolve().as_uri(),samples=current,**metrics))
    report=dict(rows=rows,label=label,points=note['regions'])
    payload=json.dumps(report).replace('<',r'\u003c')
    html=Path(__file__).with_suffix('.html').read_text(encoding='utf8')
    (dest/'Details.html').write_text(html.replace('/*DATA*/',payload),encoding='utf8')
    (dest/'measurements.json').write_text(payload,encoding='utf8')
    print([(r['title'],r.get('grain'),r.get('edge')) for r in rows])


if __name__=='__main__':
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('source',type=Path)
    cli.add_argument('label')
    cli.add_argument('dest',type=Path)
    cli.add_argument('slug')
    cli.add_argument('--render',action='store_true')
    args=cli.parse_args()
    plan(args.source,args.label,args.dest,args.slug)
    if args.render:run(args.dest,True)
