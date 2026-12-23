"""Genre-specific trials. The editor supplies the role and names the critical areas."""
from pathlib import Path
from copy import deepcopy
import hashlib,re
import numpy as np
from native_sheets import exports
from graded_album import checks,read
from creative import measure

def archive(source,brief):
    """Bind historical Lightroom run receipts to the indexed baseline without catalog edits."""
    config=read(brief)
    folder=(brief.parent/config['edition']).resolve()
    reviews={x['copy']:x for x in read(brief.parent/config['reviews'])}
    inv=read(source/'sources.json')
    inputs={r['label']:r for r in inv['rows']}
    index={r['Original stem']:r for r in exports(folder)}
    frames=[];rows=[];grades=[]
    for label,study in config['studies'].items():
        run=study['run']
        if not all(re.fullmatch('[a-zA-Z0-9_-]+',s) for s in (label,run)):raise ValueError('Invalid identity')
        root=brief.parent/config['runs']/run
        ledger=read(root/'plan.started')['input']
        receipt=read(root/(label+'-verified.json'))
        original=next(f for f in ledger['plan']['frames'] if f['key']==label)
        raw=inputs[label]
        row=index[label]
        copy=int(row['Lightroom ID'])
        if (ledger['catalog']!=inv['catalog'] or ledger['plan']['run']!=run or
            Path(original['path']).resolve()!=(Path(inv['root'])/raw['path']).resolve() or
            receipt['copy']['id']!=copy or receipt['photo']['id']!=copy or
            receipt['sha256']!=hashlib.sha256((root/(label+'.jpg')).read_bytes()).hexdigest()):
            raise ValueError('Source, proof or copy mismatch')
        edit={k:original[k] for k in ('set','masks','crop','denoise','spots','cleanRetouch') if k in original}
        frames.append(dict(key=raw['key'],label=label,chapter=study['genre'],decision='select',tags=[],
                           edit=edit,intent=original['intent']))
        rows.append(row)
        grades.append(reviews[copy])
    return folder,frames,rows,checks(rows,grades)

def field_evidence(im,detector,study):
    if study['genre'] not in ('Action','Landscape','Documentary'):raise ValueError('Unsupported genre')
    marks=study['points']
    if (len(marks)<3 or len(set(map(tuple,marks.values())))!=len(marks) or
        any(len(p)!=2 or not all(0<t<1 for t in p) for p in marks.values())):
        raise ValueError('Supply distinct named detail points')
    return dict(genre=study['genre'],metric=measure(im,detector.detect(im)),marks=marks)

def develop(frame,ev,branch):
    f=deepcopy(frame)
    edit=f['edit']
    s=edit['set']
    masks=edit.setdefault('masks',[])
    met=ev['metric']
    genre=ev['genre']
    if met['colorful']<2 or s.get('Saturation')==-100:raise ValueError('Start these trials with a color frame')
    def shift(**adjustments):
        for k,v in adjustments.items():s[k]=int(np.clip(s.get(k,0)+v,-100,100))
    def gradient(name,start,end,**settings):
        masks.append({'kind':'linear','name':name,'from':dict(x=.5,y=start),'to':dict(x=.5,y=end),'set':settings})
    if genre=='Action':
        backlit=(met['subject'] is not None and met['surround']-met['subject']>42
                 and met['tone'][1]>68 and not met['faces'])
        if branch=='light':
            if backlit:
                f['intent']='Hold the silhouette against warm layers. Quiet the sun glitter so the board reads first.'
                s.update(Temperature=min(8500,s['Temperature']+460),SplitToningHighlightHue=36,SplitToningHighlightSaturation=17)
                shift(Blacks2012=-7,Shadows2012=-7,Highlights2012=-10)
                gradient('Surface glare',.98,.72,exposure=-.46,highlights=-48,clarity=-12)
            else:
                f['intent']='Give the athlete more presence against a quieter background.'
                shift(Shadows2012=9,Highlights2012=-10)
                masks.append(dict(kind='subject',name='Athlete lift',set=dict(exposure=.16,texture=8)))
        else:
            f['intent']='Reduce the trick to a graphic shape. Compare the line tension and board clearance in black and white.'
            s.update(Saturation=-100,Contrast2012=30,Blacks2012=-28,Shadows2012=12 if backlit else 39)
            if backlit:gradient('Silver water',.98,.73,highlights=-52,exposure=-.35)
    elif genre=='Landscape':
        protect=met['tone'][2]>85
        if branch=='light':
            f['intent']='Separate foam from rock with a restrained cool sea and open up the shaded stone.'
            shift(Shadows2012=13,Whites2012=3,Highlights2012=-12 if protect else -4,
                  SaturationAdjustmentBlue=-7,LuminanceAdjustmentBlue=-12,HueAdjustmentBlue=-5)
            gradient('Soft sky',.03,.48,exposure=-.25,highlights=-16)
        else:
            f['intent']='Build a darker storm study around the line of breaking foam. Keep texture in the spray.'
            s.update(Saturation=-100,Contrast2012=33,LuminanceAdjustmentBlue=-32,
                     Blacks2012=-26,Texture=20,Clarity2012=10,Dehaze=9)
            shift(Highlights2012=-7 if protect else 0)
            gradient('Sky density',.04,.59,exposure=-.68,highlights=-18)
    elif genre=='Documentary':
        lift=13 if met['black']>2 or met['tone'][1]<40 else 6
        shift(Shadows2012=lift,Highlights2012=-10)
        if branch=='light':
            f['intent']='Keep faces and hands readable. Reduce competing colors while preserving the beach setting.'
            shift(Blacks2012=4,SaturationAdjustmentPurple=-48,SaturationAdjustmentMagenta=-40,
                  SaturationAdjustmentBlue=-20,SaturationAdjustmentOrange=-6)
            gradient('Quiet foreground',1,.66,exposure=-.27,saturation=-24)
        else:
            f['intent']='Test the exchange in monochrome. Let gesture and expression carry the moment.'
            s.update(Saturation=-100,Contrast2012=24,Blacks2012=-17,LuminanceAdjustmentOrange=13,
                     ToneCurvePV2012=[0,7,54,47,128,135,213,220,255,248])
    else:raise ValueError('Unknown genre')
    if s.get('Saturation')==-100:
        for key in list(s):
            if key.startswith('SplitToning'):del s[key]
    return f
