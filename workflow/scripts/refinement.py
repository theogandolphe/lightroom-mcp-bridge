"""Measure paired, opposing edges of a bright frame around a darker opening."""
from pathlib import Path
import numpy as np
from composition import cv2


def opening(im):
    gray=np.asarray(im.convert('L'))
    h,w=gray.shape
    if min(h,w)<400 or h<=w:return None
    blur=cv2.GaussianBlur(gray,(0,0),max(1,w/700))
    # Favor the dark inner boundary over sunlit exterior trim.
    blur=np.minimum(blur,95)
    grad=cv2.Sobel(blur,cv2.CV_32F,1,0)
    edges=[]
    for sign in (-1,1):
        a,b=(.09,.39) if sign<0 else (.61,.91)
        section=sign*grad[:,int(a*w):int(b*w)]
        xx=np.argmax(section,axis=1)+int(a*w)
        good=np.max(section,axis=1)>18
        edges.append((xx,good))
    left,right=edges
    valid=left[1]&right[1]&(np.abs((left[0]+right[0])/w-1)<.12)
    hits=[]
    span=int(.26*h)
    for j in range(int(.04*h),int(.97*h)-span,max(1,int(.015*h))):
        y=np.flatnonzero(valid[j:j+span])+j
        if len(y)<span*.83:continue
        angles=[]
        errors=[]
        for x,_ in edges:
            k,c=np.polyfit(y,x[y],1)
            angles.append(round(float(np.degrees(np.arctan(k))),3))
            errors.append(float(np.percentile(abs(x[y]-y*k-c),90)/w))
        if max(errors)>.006 or max(map(abs,angles))>6:continue
        hits.append((sum(errors),dict(angles=angles,top=round(j/h,3),bottom=round((j+span)/h,3),
                            x=[round(float(np.median(x[y])/w),3) for x,_ in edges])))
    if not hits:return None
    return min(hits,key=lambda item:item[0])[1]


def correction(evidence):
    if not evidence:return None
    a,b=evidence['angles']
    if max(abs(a),abs(b))<.65 or abs(b-a)>5:return None
    # A trial only. Perspective response varies with aspect ratio and focal length.
    return dict(angle=round((a+b)/2,2),vertical=round((a-b)*2.3/(evidence['x'][1]-evidence['x'][0])))


def inner_edges(im):
    # Independent check of the central opening. Ignore dark margins outside the frame.
    red=np.asarray(im.convert('RGB'))[:,:,0]
    h,w=red.shape
    y=np.arange(int(.60*h),int(.865*h))
    results=[]
    for level in (45,55,65):
        dark=red[y,:]<level
        dark[:,:int(.15*w)]=False
        dark[:,int(.85*w):]=False
        angles=[]
        for edge in [dark.argmax(1),w-1-dark[:,::-1].argmax(1)]:
            k,c=np.polyfit(y,edge,1)
            if np.percentile(abs(edge-y*k-c),95)>.006*w:return None
            angles.append(float(np.degrees(np.arctan(k))))
        if not np.all(dark.any(1)) or np.median(dark.sum(1))<.21*w:return None
        results.append(angles)
    if np.max(np.ptp(results,axis=0))>.3:return None
    return np.round(np.median(results,axis=0),3).tolist()


def residual(gray):
    return cv2.GaussianBlur(gray,(0,0),10)-cv2.GaussianBlur(gray,(0,0),2.4)


def defects(gray,boxes):
    # Scale all comparisons to the bridge's 1800 pixel proof width.
    h,w=gray.shape
    if w!=1800:return []
    diff=cv2.GaussianBlur(gray,(0,0),22)-cv2.GaussianBlur(gray,(0,0),5)
    _,_,stats,_=cv2.connectedComponentsWithStats(np.uint8(diff>.85))
    result=[]
    for x,y,a,b,area in stats[1:]:
        if not (21<=min(a,b) and max(a,b)<=96 and max(a,b)<=2*min(a,b) and area>.42*a*b):continue
        u,v=int(x+a/2),int(y+b/2)
        radius=int(max(a,b)*.53)+1
        if min(u,v,w-u,h-v)<radius+4:continue
        if any(l*w-radius-30<=u<=r*w+radius+30 and t*h-radius-30<=v<=z*h+radius+30 for l,t,r,z in boxes):continue
        part=gray[v-radius:v+radius,u-radius:u+radius]
        yy,xx=np.ogrid[-radius:radius,-radius:radius]
        circle=part[xx**2+yy**2<=radius**2]
        if circle.std()>4 or np.ptp(circle)>20:continue
        result.append(dict(x=round(u/w,5),y=round(v/h,5),size=round(2*radius/w,5)))
    return result


def repetition(gray,spot,crop,neighbors):
    h,w=gray.shape
    x,y=spot['x'],spot['y']
    u,v=round(x*w),round(y*h)
    pad=round(spot['size']*w/2)
    patch=residual(gray[v-pad:v+pad,u-pad:u+pad])
    left,top=crop['CropLeft'],crop['CropTop']
    width,height=crop['CropRight']-left,crop['CropBottom']-top
    hits=[]
    if patch.std()<.05:return hits
    for label,other in neighbors:
        oh,ow=other.shape
        cx,cy=round((left+x*width)*ow),round((top+y*height)*oh)
        pw,ph=round(pad*width*ow/w),round(pad*height*oh/h)
        if min(pw,ph)<7 or min(cx-pw,cy-ph,ow-cx-pw,oh-cy-ph)<7:continue
        region=other[cy-ph-6:cy+ph+6,cx-pw-6:cx+pw+6]
        target=cv2.resize(patch,(pw*2,ph*2))
        if region.std()<.05:continue
        score=float(cv2.matchTemplate(region,target,cv2.TM_CCOEFF_NORMED).max())
        if score>=.55:hits.append([label,round(score,3)])
    return hits


def detect(folder,context,label):
    from graded_album import read,digest
    from PIL import Image
    from datetime import datetime
    from subjects import Detector
    from auto_edit import proof
    f=next(r for r in read(folder/'cut.json')['frames'] if r['label']==label)
    source=read(context/'sources.json')
    target=next(r for r in source['rows'] if r['key']==f['key'])
    if target['orientation']!=1:raise ValueError('Only upright landscape studies supported')
    model=Detector()
    p=proof(folder,f,model)
    record=read(folder/'state/runs'/(read(folder/'sources.json')['slug']+'-'+read(folder/'cut.json')['revision'])/(label+'-verified.json'))
    settings=record['photo']['settings']
    crop=settings['crop']
    if crop['CropAngle'] or any(group.get('PerspectiveVertical') or group.get('PerspectiveHorizontal') for group in settings.values() if isinstance(group,dict)):
        raise ValueError('Use an unrotated proof without perspective correction')
    with Image.open(p['path']) as im:
        gray=np.array(im.convert('L'),np.float32)
        boxes=[b for _,s,b,_ in model.detect(im) if s>.18]
    spots=defects(gray,boxes)
    if not spots:return []
    def when(r):return datetime.strptime(r['time'],'%Y:%m:%d %H:%M:%S')
    matches=[[] for s in spots]
    seen={target['preview_sha256']}
    for r in source['rows']:
        if r['session']!=target['session'] or r['orientation']!=1 or r['preview_sha256'] in seen:continue
        if abs((when(r)-when(target)).total_seconds())<300:continue
        path=context/'scout/v1'/(r['key']+'.jpg')
        if not path.exists():continue
        if digest(path.read_bytes())!=r['preview_sha256']:raise ValueError('Changed camera evidence')
        seen.add(r['preview_sha256'])
        with Image.open(path) as im:
            if abs(im.width/im.height-gray.shape[1]/gray.shape[0])>.02:continue
            other=residual(np.array(im.convert('L'),np.float32))
            for i,s in enumerate(spots):
                matches[i].extend(repetition(gray,s,crop,[(r['label'],other)]))
    return [dict(spot=s,matches=sorted(hits,key=lambda h:-h[1])[:6]) for s,hits in zip(spots,matches)]


def donor(gray,spot,excluded):
    """Find a smooth donor with similar light and no isolated bright spray."""
    h,w=gray.shape
    x,y=round(spot['x']*w),round(spot['y']*h)
    r=round(spot['size']*w/2)+4
    reference=np.median(gray[y-r:y+r,x-r:x+r])
    options=[]
    for dy in range(-5,6):
        for dx in range(-6,7):
            if dx*dx+dy*dy<9:continue
            u,v=x+dx*r,y+dy*r
            if min(u,v,w-u,h-v)<=r:continue
            if any(abs(u-w*s['x'])<r+w*s['size']/2 and abs(v-h*s['y'])<r+w*s['size']/2 for s in excluded):continue
            patch=gray[v-r:v+r,u-r:u+r]
            if np.ptp(patch)>13 or abs(np.median(patch)-reference)>10:continue
            score=float(patch.std()+.1*abs(np.median(patch)-reference)+.035*(dx*dx+dy*dy))
            options.append((score,u,v))
    if not options:return None
    _,u,v=min(options)
    return dict(x=round(u/w,5),y=round(v/h,5))


def repairs(gray,report):
    proposed=[]
    for row in report:
        s=row['spot']
        threshold=.61 if s['size']>.04 else .90
        if len({name for name,score in row['matches'] if score>=threshold})<3:continue
        origin=donor(gray,s,[r['spot'] for r in report])
        if origin:proposed.append({**s,'from':origin})
    return proposed


def alignment_report(before,after):
    from PIL import Image
    with Image.open(before) as image:
        a=inner_edges(image)
    with Image.open(after) as image:
        b=inner_edges(image)
    if not a or not b:return 'Review','Could not verify both inner edges. Inspect the frame manually.'
    ok=max(map(abs,b))<min(.5,max(map(abs,a))*.6)
    return ('Second' if ok else 'Review'),(
        f'Inner edges measured {a[0]:+.2f}° and {a[1]:+.2f}° before, {b[0]:+.2f}° and {b[1]:+.2f}° after. '
        'Check the whole opening and the clearance at each edge.')


def repair_plan(folder,context,label,dest,slug):
    from PIL import Image
    from subjects import Detector
    from auto_edit import proof
    from shortlist import read,subset,save
    if dest.exists() or dest.resolve().is_relative_to(Path(read(folder/'sources.json')['root']).resolve()):
        raise ValueError('Choose a fresh project outside the RAW folder')
    f=next(r for r in read(folder/'cut.json')['frames'] if r['label']==label)
    if f['edit'].get('spots') or not f['edit'].get('cleanRetouch'):
        raise ValueError('Start with a clean study without inherited repairs')
    p=proof(folder,f,Detector())
    report=detect(folder,context,label)
    with Image.open(p['path']) as im:
        spots=repairs(np.asarray(im.convert('L'),np.float32),report)
    if not 1<=len(spots)<=6:raise ValueError('No reliable small repair set. Inspect manually.')
    f['edit']['spots']=spots
    f['intent']='Heal recurring background marks. Check for copied detail and changed edges.'
    subset(folder,dest,slug,[f])
    save(dest/'earlier.json',{f['key']:p})
    save(dest/'candidates.json',report)
    print(len(spots),'trial repairs',flush=True)


def verify(folder):
    from PIL import Image
    from subjects import Detector
    from auto_edit import proof
    from graded_album import read,digest
    f,=read(folder/'cut.json')['frames']
    before=read(folder/'earlier.json')[f['key']]
    after=proof(folder,f,Detector())
    if digest(Path(before['path']).read_bytes())!=before['hash'] or list(after['size'])!=before['size']:
        raise ValueError('Changed reference')
    def values(p):
        with Image.open(p['path']) as im:
            g=np.asarray(im.convert('L'),np.float32)
        d=cv2.GaussianBlur(g,(0,0),22)-cv2.GaussianBlur(g,(0,0),5)
        h,w=d.shape
        for s in f['edit']['spots']:
            x,y,r=round(s['x']*w),round(s['y']*h),round(s['size']*w/2)
            area=g[y-r:y+r,x-r:x+r]
            yield float(d[y-r:y+r,x-r:x+r].max()),float(np.ptp(area))
    results=[]
    for (a,u),(b,v) in zip(values(before),values(after),strict=True):
        results.append(dict(before=round(a,3),after=round(b,3),reduced=bool(b<a*.8 and v<=u+6)))
    return results


def report(folder):
    from graded_album import read,digest
    from auto_edit import proof
    from subjects import Detector
    import json
    f,=read(folder/'cut.json')['frames']
    before=read(folder/'earlier.json')[f['key']]
    after=proof(folder,f,Detector())
    results=verify(folder)
    before['path']=Path(before['path']).resolve().as_uri()
    after['path']=Path(after['path']).resolve().as_uri()
    points=[dict(x=s['x'],y=s['y'],size=s['size'],**test)
            for s,test in zip(f['edit']['spots'],results,strict=True)]
    payload=json.dumps(dict(before=before['path'],after=after['path'],spots=points,label=f['label'])).replace('<',r'\u003c')
    template=Path(__file__).with_suffix('.html').read_text(encoding='utf8')
    (folder/'Repairs.html').write_text(template.replace('/*REPAIRS*/',payload),encoding='utf8')
    return results


if __name__=='__main__':
    import argparse
    from auto_edit import develop
    parser=argparse.ArgumentParser(description='Make a separate Lightroom study of recurring marks.')
    parser.add_argument('source',type=Path)
    parser.add_argument('context',type=Path)
    parser.add_argument('label')
    parser.add_argument('dest',type=Path)
    parser.add_argument('slug')
    parser.add_argument('--develop',action='store_true')
    args=parser.parse_args()
    repair_plan(args.source,args.context,args.label,args.dest,args.slug)
    if args.develop:
        develop(args.dest)
        print(report(args.dest),'Inspect the repaired proof and neighboring texture before export.')
