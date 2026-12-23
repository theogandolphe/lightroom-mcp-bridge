"""Read rendered pixels, compare local light and propose reversible Lightroom trials."""
from pathlib import Path
import json,sys
import numpy as np
from PIL import Image
from subjects import Detector,near
from native_sheets import inspect,exports

def measure(im,rows):
    scale=min(1,640/max(im.size))
    w,h=[max(1,round(x*scale)) for x in im.size]
    rgb=np.asarray(im.convert('RGB').resize((w,h),Image.Resampling.BOX),dtype=np.float32)/255
    linear=np.where(rgb<=.04045,rgb/12.92,((rgb+.055)/1.055)**2.4)
    y=linear@np.array([.2126,.7152,.0722],dtype=np.float32)
    light=np.where(y>.008856,116*np.cbrt(y)-16,903.3*y)
    faces=[b for n,s,b,_ in rows if n=='Face' and s>=.8]
    people=[b for n,s,b,_ in rows if n=='Person' and s>=.5]
    boards=[b for n,s,b,_ in rows if n=='Board' and s>=.20 and any(near(b,p) for p in people)]
    regions=faces or people
    regions=sorted(regions,key=lambda b:-np.prod(b[2:]-b[:2]))
    def box_mask(b,pad):
        x1,y1,x2,y2=b
        x,y=(x1+x2)/2,(y1+y2)/2
        ry,rx=np.ogrid[:h,:w]
        return (((rx+.5)/w-x)/max(.001,(x2-x1)*pad))**2+(((ry+.5)/h-y)/max(.001,(y2-y1)*pad))**2<=1
    focus=regions[0] if regions else None
    ref=bg=None
    if focus is not None:
        main=box_mask(focus,.38)
        surround=~box_mask(focus,.75)
        if main.sum()>=36 and surround.sum()>=w*h*.10:
            ref=round(float(np.percentile(light[main],50 if faces else 30)),1)
            bg=round(float(np.median(light[surround])),1)
    # Hue families from the rendered RGB. Ignore near-grays and very dark pixels.
    r,g,b=rgb.transpose(2,0,1)
    high=rgb.max(2)
    low=rgb.min(2)
    span=np.maximum(.0001,high-low)
    hue=(np.where(high==r,(g-b)/span,np.where(high==g,2+(b-r)/span,4+(r-g)/span))*60)%360
    color=(span>.075)&(high>.16)&(span>.15*high)
    warm=color&((hue<60)|(hue>335))
    cool=color&(hue>=160)&(hue<250)
    palette=[]
    for a,z in zip([0,18,48,78,160,195,250,335],[18,48,78,160,195,250,335,360]):
        mask=color&(hue>=a)&(hue<z)
        if mask.mean()>.015:palette.append((float(mask.mean()),rgb[mask].mean(0)))
    for a,z in [(0,32),(32,65),(65,101)]:
        mask=~color&(light>=a)&(light<z)
        if mask.mean()>.02:palette.append((float(mask.mean()),rgb[mask].mean(0)))
    tones=['#%02x%02x%02x'%tuple(np.rint(c*255).astype(int)) for _,c in sorted(palette,key=lambda p:-p[0])[:5]]
    quarters=np.array_split(light,3,axis=0)
    bands=[round(float(np.median(x)),1) for x in quarters]
    return dict(faces=len(faces),people=len(people),board=bool(boards),
                box=focus.tolist() if focus is not None else None,subject=ref,surround=bg,
                tone=[round(float(x),1) for x in np.percentile(light,[5,50,95])],bands=bands,
                warm=round(float(warm.mean())*100,1),cool=round(float(cool.mean())*100,1),
                colorful=round(float(color.mean())*100,1),palette=tones,
                white=round(100*float((low>.975).mean()),2),black=round(100*float((high<.045).mean()),2))

def scan(folder,extras=None):
    model=Detector()
    studies=json.loads(extras.read_bytes()) if extras else {}
    result=[]
    for row in exports(folder):
        name=row['Original stem']
        with inspect(row,folder) as im:
            main=measure(im,model.detect(im))
        frames=[dict(main,path=str((folder/row['File']).resolve()),label='Selects')]
        for label,filename in studies.get(name,{}).items():
            path=(extras.parent/filename).resolve(strict=True)
            with Image.open(path) as im:
                frames.append(dict(measure(im,model.detect(im)),path=str(path),label=label))
        result.append(dict(name=name,grade=row.get('Use',''),reason=row.get('Reason',''),frames=frames))
    return result

def strategy(m,role='auto',grade=''):
    """Propose the next visual trial from this render alone. Never apply settings."""
    target=m['subject']
    delta=None if target is None else target-m['surround']
    lo,mid,hi=m['tone']
    if role=='auto':
        if m['faces']>=3 or m['people']>=4:role='Group'
        elif (delta is not None and delta < -42 and not m['faces'] and
              (m['warm']>65 or m['colorful']<2) and lo>42):role='Silhouette'
        elif m['board'] and m['people']:role='Action'
        elif m['faces']:role='Portrait'
        elif m['people']:role='People'
        elif min(m['warm'],m['cool'])>=15 and hi-lo>=60 and mid<30:role='Graphic'
        else:role='Place'
    if role=='Silhouette':
        title='Keep the gesture in silhouette'
        trial='Keep the dark outline intact. Use a shallow gradient to soften the brightest part of the backdrop if it competes with the gesture.'
        check='At 100%, look for merged limbs, halos or clipped lines. Retain enough space around the gesture to read it at thumbnail size.'
    elif role=='Group':
        title='Balance the group'
        trial='Compare faces from left to right. Lift the shaded faces individually with a feathered mask. Hold the brightest forehead as the upper limit.'
        check='Count every person and inspect eyes and expressions. A group average can hide an unusable face.'
    elif role=='Action':
        title='Separate the athlete from the setting'
        if delta is not None and delta < -30:
            trial='Try a linear gradient over the brightest background band. Subtract the athlete and equipment. Test a small midtone lift on the athlete only if the fabric holds detail.'
        else:
            trial='Compare the outline against the busiest part of the scene. Reduce local contrast behind the athlete if spray or texture pulls attention away.'
        check='Inspect face, hands and equipment at native size. Stop lifting shadows when grain overtakes detail. Check the direction of travel.'
    elif role=='Portrait':
        if delta is not None and delta>10:
            title='Keep the light on the face'
            trial='The face already stands out. Keep its exposure steady. Test a soft burn on the brightest competing edge and compare the catchlights.'
        else:
            title='Give the face more presence'
            trial='Test a soft mask on the darker side of the face. Protect the lit cheek and retain a visible difference between the two sides.'
        check='Check the nearer eye, skin texture and hairline at 100%. Compare skin against the original in a color-managed view.'
    elif role=='People':
        title='Keep the person in context'
        trial='Find the face or gesture manually. Compare a tighter crop with the environmental frame before adding contrast to the figure.'
        check='Check limbs and edge distractions. The detected body may belong to a passerby.'
    elif role=='Graphic':
        title='Build around the strongest diagonal'
        trial='Test a close crop where the dark and bright shapes meet. Keep the cleanest edge and compare a square against the full composition.'
        check='Inspect texture in the deepest fold, stray lettering and the remaining pixel dimensions before choosing a print size.'
    elif role=='Place':
        if hi-lo<42:
            title='Test depth in the midtones'
            trial='Compare a gentle midtone curve with the soft original. Retain the softer version when haze separates the planes.'
        elif m['bands'][0]>m['bands'][2]+20:
            title='Balance upper and lower light'
            trial='Try a graduated highlight reduction across the upper third. Exclude skyline details and stop if the atmosphere turns gray.'
        else:
            title='Choose a visual anchor'
            trial='Identify the strongest shape or pool of light. Try a restrained local burn on the competing edge. Keep the wider view if the setting carries the story.'
        check='Check horizon, parallel edges and corner distractions. Confirm the anchor visually before masking.'
    else:raise ValueError('Unknown treatment')
    if m['colorful']<2:
        color='Near monochrome. Build separation with luminance. Check that neighboring shapes stay distinct without color.'
    elif m['warm']>65:
        color='Warm colors dominate. Preserve that bias if it describes the light. Check reds and oranges for lost texture before increasing saturation.'
    elif role=='Graphic':
        color='Let the two strongest hues carry the frame. Test a local midtone lift in the darker field while keeping its deepest edge intact.'
    elif min(m['warm'],m['cool'])>=10:
        color='Warm and cool colors already coexist. Try separating their brightness before adding saturation. Check the transition around skin and reflective surfaces.'
    elif m['cool']>30:
        color='Cool colors dominate. Compare blue and aqua luminance separately. Protect neutral whites and any warm accents.'
    elif m['warm']>=20:
        color='Retain the warm midtones. Check a neutral reference before cooling the shadows. Avoid pushing skin and stone toward the same orange.'
    else:
        color='Keep the restrained palette. Compare a single local color accent against a quieter version before raising global vibrance.'
    if grade=='Reserve':
        title='Review the technical limit first'
        trial='Keep this frame in Reserve. Check the recorded issue at native size and compare neighboring frames before spending time on a creative edit.'
    return dict(role=role,title=title,trial=trial,color=color,check=check)

def render(items,dest,notes=None):
    import os
    from urllib.parse import quote
    if not items:raise ValueError('Empty album')
    for item in items:
        item["note"]=(notes or {}).get(item["name"],"")
        for i,m in enumerate(item['frames']):
            m['ideas']={role:strategy(m,role,item['grade'] if i==0 else '') for role in ['auto','Portrait','Action','Silhouette','Group','People','Place','Graphic']}
            if 'path' in m:
                p=Path(m.pop('path'))
                try:m['url']=quote(Path(os.path.relpath(p,dest.parent)).as_posix())
                except ValueError:m['url']=p.as_uri()
    template=Path(__file__).with_name('creative.html').read_text(encoding='utf8')
    with dest.open('x',encoding='utf8') as out:
        out.write(template.replace('/*DATA*/',json.dumps(items).replace('<',r'\u003c')))

if __name__=='__main__':
    folder,dest,*extra=map(Path,sys.argv[1:])
    render(scan(folder,extra[0] if extra else None),dest,json.loads(extra[1].read_bytes()) if len(extra)>1 else None)
