"""Framing evidence in displayed-image coordinates. No Adobe writes."""
from pathlib import Path
import cv2
import numpy as np
from PIL import Image
from subjects import Detector,near

def lines(image):
    gray=np.asarray(image.convert('L'))
    raw=cv2.createLineSegmentDetector().detect(gray)[0]
    h,w=gray.shape
    out=[]
    if raw is None:return out
    for x,y,u,v in raw.reshape(-1,4):
        dx,dy=float(u-x),float(v-y)
        vertical=abs(dy)>abs(dx)
        along,across,extent=(dy,dx,h) if vertical else (dx,dy,w)
        if abs(along)<.075*extent or abs(across)>.12*abs(along):continue
        out.append(dict(v=vertical,angle=round(float(np.degrees(np.arctan(across/along))),2),
                        length=abs(along)/extent,xy=[float(x/w),float(y/h),float(u/w),float(v/h)]))
    return sorted(out,key=lambda r:-r['length'])

def guides(rows):
    # Seek separated parallel uprights. One mast or diagonal shoreline is insufficient.
    uprights=[r for r in rows if r['v']]
    def position(r):return (r['xy'][0]+r['xy'][2])/2
    pairs=[(a,b) for a in uprights for b in uprights if
           position(a)<.45 and position(b)>.55 and position(b)-position(a)>.24 and
           abs(a['angle']-b['angle'])<=1.3 and min(a['length'],b['length'])>=.09]
    pair=max(pairs,key=lambda p:sum(r['length'] for r in p),default=())
    horizontal=[r for r in rows if not r['v'] and .08<(r['xy'][1]+r['xy'][3])/2<.92]
    level=[]
    for a in horizontal:
        group=[b for b in horizontal if abs(b['angle']-a['angle'])<.7 and abs(sum(b['xy'][1::2])-sum(a['xy'][1::2]))<.09]
        spans=sorted(sorted(r['xy'][::2]) for r in group)
        end=coverage=0
        for x,u in spans:
            coverage+=max(0,u-max(end,x))
            end=max(end,u)
        if coverage>=.4 and (len(group)>1 or coverage>=.6):
            level=group
            break
    return dict(vertical=list(pair),horizontal=level[:5])

def rider(rows):
    valid=[]
    for name,s,b,_ in rows:
        if name!='Person' or s<.55:continue
        for kind,q,board,_ in rows:
            if kind!='Board' or q<.5 or not near(board,b):continue
            x,y,u,v=board
            if u-x<1.35*(v-y) or (y+v)/2<b[1]+.66*(b[3]-b[1]):continue
            valid.append((b,board))
    return valid[0] if len(valid)==1 else None

def motion(before,after,first,second):
    if first is None or second is None or before.size!=after.size:return None
    def center(b):return (b[0]+b[2])/2
    moves=[center(b)-center(a) for a,b in zip(first,second)]
    if abs(moves[0]-moves[1])>.035:return None
    for b,c in zip(first,second):
        if not .7<(c[2]-c[0])/(b[2]-b[0])<1.4:return None
    def background(im,pair):
        gray=np.asarray(im.convert('L'))
        mask=np.full(gray.shape,255,np.uint8)
        l=max(0,int((min(p[0] for p in pair)-.13)*im.width))
        r=min(im.width,int((max(p[2] for p in pair)+.13)*im.width))
        mask[:,l:r]=0
        return cv2.SIFT_create(1800,contrastThreshold=.01).detectAndCompute(gray,mask)
    k,x=background(before,first)
    l,y=background(after,second)
    if x is None or y is None or min(len(x),len(y))<8:return None
    unique={}
    for m,n in cv2.BFMatcher().knnMatch(x,y,k=2):
        if m.distance>=.78*n.distance:continue
        p=k[m.queryIdx].pt
        unique[tuple(round(a/5) for a in p)]=(p,l[m.trainIdx].pt)
    if len(unique)<6:return None
    a,b=np.array(list(unique.values())).transpose(1,0,2)
    d=b-a
    keep=max((np.linalg.norm(d-z,axis=1)<.005*before.width for z in d),key=np.sum)
    if keep.sum()<6 or np.ptp(a[keep,0])<before.width*.075:return None
    shift=np.median(d[keep,0])/before.width
    delta=np.mean(moves)-shift
    if not .022<abs(delta)<.25:return None
    return dict(direction='right' if delta>0 else 'left',matches=int(keep.sum()),
                background=round(float(shift),4),travel=round(float(delta),4))

def landscape(im):
    # Detect a broad near-horizontal change, even when defocus breaks the edge into short segments.
    h=round(480*im.height/im.width)
    if h<40 or h>2400:return dict(border=[],boundary=[])
    gray=np.asarray(im.convert('L').resize((480,h)),dtype=np.float32)
    border=[]
    for side,a in [('top',gray),('bottom',gray[::-1])]:
        # A compact contrasting feature reaching toward a uniform border may be a roof or cross.
        limit=max(4,round(h*.065))
        ends=np.hstack((a[:limit,:80],a[:limit,-80:]))
        if ends.std()>20:continue
        mask=np.abs(a[:limit,100:380]-np.median(ends))>75
        if np.sum((mask.sum(1)>=10)&(mask.sum(1)<150))>=3:border.append(side)
    blurred=cv2.GaussianBlur(gray,(0,0),2)
    edge=blurred[6:]-blurred[:-6]
    edge[:int(h*.1)]=0
    edge[-int(h*.1):]=0
    xs=np.arange(480)
    ys=np.argmax(abs(edge),axis=0)
    strength=edge[ys,xs]
    boundary=[]
    best=0
    for slope in np.arange(-.09,.091,.005):
        offsets=np.round((ys-xs*slope+50)/3).astype(int)
        candidates=np.bincount(offsets[abs(strength)>24])
        if not candidates.size:continue
        j=np.argmax(candidates)
        keep=(abs(offsets-j)<=1)&(abs(strength)>24)
        if keep.sum()<225 or keep.sum()<=best:continue
        if keep[:100].sum()<35 or keep[-100:].sum()<35 or abs(np.sign(strength[keep]).mean())<.8:continue
        k,c=np.polyfit(xs[keep],ys[keep]+3,1)
        if np.std(ys[keep]+3-k*xs[keep])>1.9:continue
        best=keep.sum()
        boundary=[dict(angle=round(float(np.degrees(np.arctan(k))),2),xy=[0,c/h,1,(c+480*k)/h])]
    return dict(border=border,boundary=boundary)

def analyze(im,detector):
    small=im.copy() if max(im.size)<=1800 else im.resize(tuple(round(d*1800/max(im.size)) for d in im.size),Image.Resampling.BILINEAR)
    rows=detector.detect(small)
    boxes=[dict(label=n,box=b.tolist()) for n,s,b,e in rows if
           (n=='Person' and s>=.45) or (n=='Face' and s>=.82) or
           (n=='Board' and s>=.23 and any(p=='Person' and score>=.45 and near(b,t) for p,score,t,_ in rows))]
    pair=rider(rows)
    people=[x['box'] for x in boxes if x['label']=='Person']
    anchor=pair[0] if pair is not None else people[0] if len(people)==1 else None
    return dict(width=im.width,height=im.height,boxes=boxes,anchor=None if anchor is None else list(map(float,anchor)),
                **guides(lines(small)),**landscape(small))

def boxes_crop(frame,ratio,direction):
    # Largest inscribed rectangle, subject to a protected envelope around every detection.
    original=frame['width']/frame['height']
    w,h=min(1,ratio/original),min(1,original/ratio)
    if w*h<.5:return None
    lower=np.zeros(2)
    upper=1-np.array([w,h])
    if frame.get('border') and h<.999:return None
    for row in frame['boxes']:
        box=np.array(row['box'])
        upper=np.minimum(upper,np.maximum(0,box[:2]-.035))
        lower=np.maximum(lower,np.minimum(1,box[2:]+.035)-[w,h])
    if np.any(lower>upper+1e-8):return None
    anchor=frame['anchor']
    x=(1-w)/2
    if anchor is not None:
        x=(anchor[0]+anchor[2])/2-w*{'right':.37,'left':.63,'still':.5}[direction]
    x,y=np.clip([x,(1-h)/2],lower,upper)
    return list(map(float,[x,y,w,h]))

def options(frame):
    for mode in ['left','right','still']:
        frame[mode]={key:boxes_crop(frame,ratio,mode) for key,ratio in
                     [('16:9',16/9),('3:2',1.5),('5:4',1.25),('1:1',1),('4:5',.8),('2:3',2/3)]}
        frame[mode]['Original']=[0,0,1,1]
    return frame

def direction(album,key,detector):
    from contact import preview
    ordered=album['rows']
    i=next(i for i,r in enumerate(ordered) if r['key']==key)
    def load(row):
        root=Path(album['root']).resolve()
        if not (root/row['path']).resolve().is_relative_to(root):raise ValueError('Outside shoot')
        current=row.copy()
        im=preview(root,current)
        if current['preview_sha256']!=row['preview_sha256']:raise ValueError('Changed preview')
        return im
    results=[]
    for j in [i-1,i+1]:
        if not 0<=j<len(ordered) or ordered[i]['sequence']!=ordered[j]['sequence']:continue
        a,b=ordered[min(i,j)],ordered[max(i,j)]
        with load(a) as first,load(b) as last:
            drift=motion(first,last,rider(detector.detect(first)),rider(detector.detect(last)))
        if drift:results.append(dict(drift,start=a['label'],end=b['label']))
    if len({r['direction'] for r in results})!=1:return None
    return max(results,key=lambda r:r['matches'])
