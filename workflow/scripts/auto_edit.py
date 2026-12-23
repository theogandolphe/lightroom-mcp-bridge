"""Generate isolated Lightroom studies from measured camera previews, then evaluate the proofs."""
from pathlib import Path
import argparse, json, re, subprocess
from copy import deepcopy
from PIL import Image
from creative import measure
from subjects import Detector
from shortlist import subset, read, digest, save
from editorial import build as editorial_plan

BASE=Path(__file__).resolve().parents[1]


def bound(v,lo,hi):
    return max(lo,min(hi,v))


def framing(x):
    # Original aspect only. Do not infer direction of travel from a bounding box.
    boxes=[t['box'] for t in x['targets'] if t['kind'] in ('Person','Board','Face')]
    if not boxes or x['genre']=='Group' or not any(t['kind']=='Person' for t in x['targets']):
        return None
    l,t,r,b=min(q[0] for q in boxes),min(q[1] for q in boxes),max(q[2] for q in boxes),max(q[3] for q in boxes)
    moving=x['genre']=='Action'
    scale=round(max(.64 if moving else .76,(r-l)/(.57 if moving else .82),(b-t)/.77),3)
    if scale>.965:return None
    half=scale/2
    cx=bound(.5+.55*((l+r)/2-.5),half,1-half)
    cy=bound(.5+.7*((b+t)/2-.5),half,1-half)
    if min(l-cx+half,cx+half-r,t-cy+half,cy+half-b)<.06*scale:return None
    return dict(ratio='original',scale=scale,angle=0,subject=dict(x=round(cx,4),y=round(cy,4)),place=dict(x=.5,y=.5))


def caution(x,task):
    if task['held']:return 'Held or reserved'
    if task['mark'].startswith('Check'):return task['mark']
    flags=set(x['warnings'])
    if ('Alignment' in flags and not x.get('leadCrop')) or ('Perspective' in flags and not x.get('pairedOpening')):
        return 'Check horizon and verticals'
    if flags & {'Focus','Limited edge evidence'}:return 'Check subject focus'
    if {'Motion risk','Shadow noise risk'}<=flags:return 'Check motion and dark fabric at native size'
    if x['genre']=='Possible action':return 'Confirm rider position'
    return ''


def propose(f,x):
    m=x['metrics']
    role=x['genre']
    silhouette=x['idea']['role']=='Silhouette'
    face=role=='Portrait' and m['faces']==1 and m['box'] and m['subject'] is not None
    action=role=='Action'
    lo,mid,hi=m['tone']
    exp=bound((72-hi)/54,-.28,.68)
    if silhouette:exp=bound((83-hi)/60,-.23,.18)
    s=dict(Exposure2012=round(exp,2),Contrast2012=round(bound(34-(hi-lo)*.31,10,26)),
           Highlights2012=-round(bound(18+(hi-54)*.82,14,60)),Shadows2012=6 if silhouette else round(bound(37-lo*.85,14,36)),
           Whites2012=5 if hi<84 else -3,Blacks2012=-19 if silhouette else -9 if lo>7 else -3,
           Texture=2 if face else 8,Clarity2012=0 if face else 4,Vibrance=round(bound(13-m['colorful']*.14,1,12)),
           Saturation=-5,SharpenEdgeMasking=72,PostCropVignetteAmount=-6)
    masks=[]
    def grad(name,start,end,exp):
        masks.append(dict(kind='linear',name=name,**{'from':dict(x=.5,y=start),'to':dict(x=.5,y=end)},set=dict(exposure=exp,highlights=-15)))
    if silhouette:
        s.update(SplitToningHighlightHue=37,SplitToningHighlightSaturation=15,Contrast2012=26)
        grad('Quiet foreground',1,.76,-.3)
        goal='Hold the outline against warm light and preserve the spray.'
    elif face:
        l,t,r,b=m['box']
        lift=round(bound((47-m['subject'])/68,.07,.38),2)
        masks.append(dict(kind='radial',name='Face light',center=dict(x=round((l+r)/2,4),y=round((t+b)/2,4)),
                      size=dict(w=round(min(.68,(r-l)*1.36),4),h=round(min(.68,(b-t)*1.34),4)),feather=87,
                      set=dict(exposure=lift,shadows=9,highlights=-12)))
        grad('Lower edge',1,.69,-.22)
        s.update(SplitToningHighlightHue=39,SplitToningHighlightSaturation=6,HueAdjustmentBlue=-11)
        goal='Favor the face over bright clothing while preserving the direction of light.'
    elif action:
        lift=round(bound((26-(m['subject'] if m['subject'] is not None else 23))/50,.07,.32),2)
        masks.append(dict(kind='subject',name='Rider separation',set=dict(exposure=lift,shadows=9,texture=5,highlights=-15)))
        s.update(HueAdjustmentBlue=-10,SaturationAdjustmentBlue=-9,SplitToningHighlightHue=38,SplitToningHighlightSaturation=8)
        goal='Keep dark fabric in shade and distinguish the rider from the water.'
        if x.get('riderStudy'):
            masks.clear()
            goal='Measure the rider against nearby water before applying local fill.'
    else:
        goal=x['idea']['trial']
        if m['bands'][0]>mid+6:grad('Bright upper edge',0,.32,-.28)
        if m['bands'][2]>mid+6:grad('Bright lower edge',1,.74,-.22)
        if role=='Landscape / place':s.update(Dehaze=6,LuminanceAdjustmentBlue=-9)
    iso=x['meta']['iso'] or 100
    s['LuminanceSmoothing']=round(bound(iso/65,4,26))
    edit=dict(set=s,masks=masks,cleanRetouch=True)
    crop=framing(x) if 'travel' not in x else None
    if x.get('leadCrop'):
        goal='Check the full frame before leveling and leaving room for travel.'
    if crop and not face:edit['crop']=crop
    result=deepcopy(f)
    tags=set(f['tags'])
    if action:tags.add('action')
    result.update(decision='select',intent=goal,tags=sorted(tags),edit=edit)
    if x.get('pairedOpening'):
        edit['set']['PerspectiveVertical']=0
        result['intent']='Measure the opening before correcting the uprights.'
    return result


def first(source,dest,slug,labels):
    if dest.exists():raise ValueError('Choose a fresh study folder')
    if dest.resolve().is_relative_to(Path(read(source/'sources.json')['root']).resolve()):
        raise ValueError('Keep study outputs outside the RAW folder')
    plan=editorial_plan(source)
    tasks={x['key']:x for x in plan['rows']}
    evidence={x['key']:x for x in read(source/'scout/review.json')}
    frames=read(source/'cut.json')['frames']
    requested=set(labels)
    if not requested:
        requested={f['label'] for f in frames if tasks[f['key']]['mark']=='Keep' or f['decision']=='select'}
    if not requested or not requested<={f['label'] for f in frames}:raise ValueError('Choose known frames or mark Keep')
    chosen=[]
    skipped={}
    model=None
    for f in frames:
        if f['label'] not in requested:continue
        x=evidence[f['key']]
        if x['genre']=='Action' and not tasks[f['key']]['held']:
            from action import travel,lead_crop
            if model is None:model=Detector()
            x['travel']=travel(read(source/'sources.json'),evidence,f['key'],model)
            if x['travel']:x['leadCrop']=lead_crop(x)
            if not x.get('leadCrop') and x['metrics']['people']==1 and x['idea']['role']!='Silhouette':
                x['riderStudy']=True
        if x['genre']=='Landscape / place' and 'Perspective' in x['warnings'] and x['orientation'] in (6,8):
            from scout import capture
            from refinement import opening,correction
            album=read(source/'sources.json')
            row=next(r for r in album['rows'] if r['key']==f['key'])
            im,_=capture(Path(album['root']),row)
            with im:
                x['pairedOpening']=correction(opening(im))
        why=caution(x,tasks[f['key']])
        if why:skipped[f['label']]=why
        else:chosen.append(propose(f,x))
    if not chosen:raise ValueError('Review first '+str(skipped))
    if len(chosen)>500:raise ValueError('Split into chapters of at most 500 frames')
    subset(source,dest,slug,chosen)
    save(dest/'study.json',dict(source=str(source.resolve()),skipped=skipped,
         evidence={f['key']:evidence[f['key']] for f in chosen},cut=digest((dest/'cut.json').read_bytes())))
    print(len(chosen),'proposed',skipped,flush=True)


def develop(project):
    subprocess.run(['node','studio.mjs','project',str(project.resolve()),'develop'],cwd=BASE,check=True)


def proof(folder,f,model):
    album=read(folder/'sources.json')
    cut=read(folder/'cut.json')
    if digest((folder/'sources.json').read_bytes())!=cut['sources']:raise ValueError('Changed inventory')
    run=album['slug']+'-'+cut['revision']
    if not re.fullmatch('[a-z0-9-]{1,53}',run) or not re.fullmatch('[a-zA-Z0-9_-]{1,48}',f['label']):
        raise ValueError('Invalid study identity')
    if read(folder/'state/release'/run/'cut.started')['input']['cut']!=cut:raise ValueError('Changed recipe')
    root=folder/'state/runs'/run
    path=root/(f['label']+'.jpg')
    record=read(root/(f['label']+'-verified.json'))
    if (digest(path.read_bytes())!=record['sha256'] or record['copy']['id']!=record['photo']['id']
            or not record['photo']['virtualCopy'] or record['copy']['name']!=album['slug']+' '+cut['revision']+' - '+f['label']):
        raise ValueError('Changed proof')
    with Image.open(path) as im:
        m=measure(im,model.detect(im))
        size=im.size
    return dict(path=str(path.resolve()),hash=record['sha256'],copy=record['copy']['id'],size=size,
                wb=record['photo']['settings']['whiteBalance'],metrics=m)


def revise(f,x,p):
    out=deepcopy(f)
    m=p['metrics']
    e=out['edit']
    s=e['set']
    masks=e['masks']
    subject=m['subject']
    role=x['idea']['role']
    changes=[]
    if x.get('riderStudy'):
        from rider_light import fill
        mask=fill(x,p)
        if mask:
            masks.append(mask)
            out['intent']='Lift shaded subject tones only. Check dark fabric against nearby water and inspect spray.'
            return out
    wb=p['wb']
    def warmer(delta):
        if 3200<=wb.get('Temperature',0)<=7600:
            s.update(Temperature=wb['Temperature']+delta,Tint=wb['Tint'])
    if m['white']>1:
        s['Highlights2012']=max(-85,s['Highlights2012']-22)
        s['Exposure2012']=round(s['Exposure2012']-.18,2)
        changes.append('Reduce the bright tail of the histogram.')
    if x.get('leadCrop'):
        e['crop']=x['leadCrop']
        d=x['travel']
        changes.append(f"Level the horizon and leave room to the {d['direction']} based on {d['start']} and {d['end']}. Check wing and foil clearance.")
    if x.get('pairedOpening'):
        from refinement import opening, correction, inner_edges
        with Image.open(p['path']) as image:
            c=correction(opening(image))
            baseline=inner_edges(image)
        if not c or not baseline or max(map(abs,baseline))<.6 or abs(c['angle'])>3 or abs(c['vertical'])>20:
            # A weak geometry estimate must not abort unrelated studies.
            s.update(Saturation=-100,Contrast2012=28)
            out['intent']='Geometry uncertain. Compare monochrome only and inspect alignment manually.'
            return out
        s['PerspectiveVertical']=c['vertical']
        e['crop']=dict(angle=c['angle'],ratio='original',scale=.98,subject=dict(x=.5,y=.5),place=dict(x=.5,y=.5))
        changes.append('Balance both sides of the opening. Check the top and bottom margins.')
    elif role=='Silhouette':
        warmer(720)
        s.update(Blacks2012=-32,Contrast2012=34,SplitToningHighlightSaturation=20,Shadows2012=-7)
        changes.append('Try deeper blacks and amber highlights while keeping the outline dark.')
    elif x['genre']=='Portrait' and m['faces']==1 and subject is not None:
        if subject<42 and m['white']<.5:
            gain=round(bound((42-subject)/43,.09,.48),2)
            s['Exposure2012']=round(s['Exposure2012']+gain,2)
            s['Shadows2012']=min(53,s['Shadows2012']+round(gain*24))
            changes.append('Lift the shaded face and protect existing highlights.')
        if m['black']>3:s['Blacks2012']+=6
        if p['size'][1]/p['size'][0]>1.38 and m['box'][3]<.46 and m['people']==1 and not e.get('crop'):
            e['crop']=dict(ratio='4:5',scale=1,angle=0,subject=dict(x=.5,y=.418),place=dict(x=.5,y=.5))
            changes.append('Test a tighter vertical frame. Check hands and the lower edge.')
        s.update(SplitToningShadowHue=201,SplitToningShadowSaturation=6,SaturationAdjustmentOrange=-8)
        changes.append('Cool shaded areas slightly and restrain orange skin tones.')
    elif x['genre']=='Action':
        if not x.get('riderStudy') and m['faces']==1 and subject is not None and subject<23 and m['surround']>subject:
            l,t,r,b=m['box']
            masks.append(dict(kind='radial',name='Shaded profile',center=dict(x=round((l+r)/2,4),y=round((t+b)/2,4)),
                         size=dict(w=round(min(.4,(r-l)*2.1),4),h=round(min(.4,(b-t)*1.8),4)),
                         feather=90,set=dict(exposure=round(min(.51,(23-subject)/25),2),shadows=11)))
            changes.append('Concentrate fill on the face. Preserve shaded fabric.')
        if m['cool']>35:warmer(410)
        s.update(HueAdjustmentBlue=-17,SplitToningHighlightSaturation=11)
        changes.append('Compare warm highlights against cooler water.')
    else:
        s.update(Saturation=-100,Contrast2012=30,Blacks2012=-16)
        changes.append('Compare monochrome separation with the color edit.')
    out['intent']=' '.join(changes)
    return out


def second(folder):
    spec=read(folder/'study.json')
    if digest((folder/'cut.json').read_bytes())!=spec['cut']:raise ValueError('Study changed')
    frames=read(folder/'cut.json')['frames']
    model=Detector()
    before={f['key']:proof(folder,f,model) for f in frames}
    revised=[revise(f,spec['evidence'][f['key']],before[f['key']]) for f in frames]
    dest=folder/'alternative'
    if not dest.exists():
        subset(folder,dest,read(folder/'sources.json')['slug'],revised,'02')
        save(dest/'earlier.json',before)
    elif (read(dest/'cut.json')['frames']!=revised or
          read(dest/'earlier.json')!=json.loads(json.dumps(before))):
        raise ValueError('Alternative changed')
    return dest


def recommend(x,a,b):
    # Compare like with like. A newly detected face changes the luminance sample.
    def flags(m):
        issues=[]
        if m['white']>1:issues.append('bright clipping risk')
        if m['black']>4:issues.append('deep shadows')
        if x['genre']=='Portrait' and m['faces']!=1:issues.append('check face location')
        if x['genre']=='Group' and m['faces']<x['metrics']['faces']:issues.append('check all faces')
        if x['genre']=='Action' and not m['people']:issues.append('check rider position')
        return issues
    left,right=flags(a),flags(b)
    if left and right:return 'Review','Both renders need a visual check. '+', '.join(sorted(set(left+right)))
    if left or right:
        return ('Second' if left else 'First'),'Check the other render for '+', '.join(left or right)+'.'
    if x['idea']['role']=='Silhouette':
        if all(m['subject'] is not None and not m['faces'] for m in (a,b)):
            diff=[m['surround']-m['subject'] for m in (a,b)]
            if abs(diff[1]-diff[0])>=3:
                return ('Second' if diff[1]>diff[0] else 'First'),'Greater separation between the outline and background. Inspect the board edge.'
    elif all(m['faces']==1 and m['subject'] is not None for m in (a,b)):
        if x['genre']=='Action' and b['subject']>=b['surround'] and a['subject']<a['surround']-10:
            return 'First','The face has overtaken the backlight. Check for an artificial lift.'
        if a['subject']<42 and a['subject']+2<=b['subject']<=56:
            return 'Second','More light on the shaded face. Check texture, grain and mask edges.'
    return 'Review','No clear technical preference. Compare the gesture, frame edges and color.'


def compare(folder):
    alt=second(folder)
    spec=read(folder/'study.json')
    earlier=read(alt/'earlier.json')
    model=Detector()
    records=[]
    def native(project):
        root=project/'editions'/(read(project/'sources.json')['slug']+'-'+read(project/'cut.json')['revision'])
        if not (root/'review/review.json').exists():return {}
        from editorial import reviewed
        from trials import edition
        _,_,entries=edition(project)
        notes=reviewed(entries,read(root/'review/review.json'))
        for entry in entries:
            path=(root/entry['File']).resolve()
            if not path.is_relative_to(root.resolve()) or digest(path.read_bytes())!=entry['SHA256']:
                raise ValueError('Changed review JPEG')
        return notes
    initial,notes=native(folder),native(alt)
    for f in read(alt/'cut.json')['frames']:
        key=f['key']
        a=earlier[key]
        b=proof(alt,f,model)
        if a['copy']==b['copy'] or a['hash']==b['hash']:raise ValueError('Identical study outputs')
        x=spec['evidence'][key]
        pick,why=recommend(x,a['metrics'],b['metrics'])
        if x.get('riderStudy'):
            from rider_light import audit
            pick='Review'
            why=audit(x,a['path'],b['path']) if f['edit']['masks'] else 'No reliable fill target. Compare color only.'
        if x.get('leadCrop'):
            from action import verify
            pick,why=verify([a['path'],b['path']],x['travel']['direction'],model)
        if x.get('pairedOpening') and not f['edit'].get('crop'):
            pick,why='Review','Geometry uncertain. Neither proof has automatic perspective correction.'
        elif x.get('pairedOpening'):
            from refinement import alignment_report
            pick,why=alignment_report(a['path'],b['path'])
        for r in (a,b):
            r['path']=Path(r['path']).relative_to(folder.resolve()).as_posix()
        first_note,note=initial.get(a['copy']),notes.get(b['copy'])
        if any(n and n['source']!=f['label'] for n in (first_note,note)):raise ValueError('Wrong native review')
        if first_note and first_note['grade']=='Reserve':
            pick='Review'
            why='Both proofs held after native review.' if note and note['grade']=='Reserve' else 'Native review ruled out the first proof.'
        elif note and note['grade']=='Reserve':
            pick,why='Review','The native review ruled out the second proof. Inspect the first before proceeding.'
        detail='   /   '.join(f"{label} · {n['grade']} · {n['reason']}" for label,n in [('First',first_note),('Second',note)] if n)
        records.append(dict(note=detail,label=f['label'],key=key,first=a,second=b,pick=pick,reason=why,
                            change=f['intent'],genre=x['genre'],warnings=x['warnings']))
        print(f['label'],pick,why)
    report=dict(records=records,skipped=spec['skipped'],review=(Path(spec['source'])/'scout/Review.html').as_uri())
    payload=json.dumps(report,ensure_ascii=True).replace('<',r'\u003c')
    template=Path(__file__).with_suffix('.html').read_text(encoding='utf8')
    (folder/'comparison.json').write_text(payload,encoding='utf8')
    (folder/'Compare.html').write_text(template.replace('/*REPORT*/',payload),encoding='utf8')
    return report


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    modes=parser.add_subparsers(dest='mode',required=True)
    for mode in ['plan','run','resume','compare']:
        cmd=modes.add_parser(mode)
        if mode in ('plan','run'):cmd.add_argument('source',type=Path)
        cmd.add_argument('folder',type=Path)
        if mode in ('plan','run'):
            cmd.add_argument('slug')
            cmd.add_argument('labels',nargs='*')
    args=parser.parse_args()
    folder=args.folder.resolve()
    if args.mode in ('plan','run'):
        source=args.source.resolve()
        if not (source/'scout/review.json').exists():
            import sys
            subprocess.run([sys.executable,'scripts/scout.py',str(source)],cwd=BASE,check=True)
        first(source,folder,args.slug,args.labels)
    if args.mode=='plan':return
    if args.mode!='compare':
        spec=read(folder/'study.json')
        if digest((folder/'cut.json').read_bytes())!=spec['cut']:raise ValueError('Study changed')
        develop(folder)
        develop(second(folder))
    compare(folder)


if __name__=='__main__':main()
