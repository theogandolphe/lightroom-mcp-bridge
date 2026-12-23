"""Measure local evidence on native JPEG pixels. No grades or subject detection."""
import json
from pathlib import Path
import numpy as np
from native_sheets import exports, inspect, crop
from PIL import ImageFilter

def edge_samples(y):
    # Average across the edge tangent to reduce single-pixel grain.
    a=(y[:-2]+2*y[1:-1]+y[2:])*.25
    slope=abs(a[:,2:]-a[:,:-2])
    mid=slope[:,5:-5]
    wide=abs(a[:,12:]-a[:,:-12])
    # Reject reversals such as fine stripes within a transition.
    travel=sum(abs(a[:,i+2:i+2+wide.shape[1]]-a[:,i:i+wide.shape[1]]) for i in range(0,12,2))
    peak=(mid>slope[:,4:-6])&(mid>=slope[:,6:-4])
    take=peak&(wide>=42)&(travel<=wide*1.22)&(mid>=wide*.15)
    # Also measure the upper end of the resolved edge distribution.
    return mid[take]/wide[take]

def measure(region):
    y=np.asarray(region.convert('L'),dtype=np.float32)
    if min(y.shape)<32:raise ValueError('Use at least 32 pixels per side')
    edges=np.concatenate([edge_samples(y),edge_samples(y.T)])
    # Reblur test on coherent gradients. Restrict to structured pixels at the broad scale.
    l=region.convert('L')
    def grad(radius):
        blurred=np.asarray(l.filter(ImageFilter.GaussianBlur(radius)),dtype=np.float32)
        dy,dx=np.gradient(blurred)
        return np.hypot(dx,dy)
    fine,wide=grad(1),grad(3)
    mask=wide>5
    ratio=float(np.linalg.norm(fine[mask])/np.linalg.norm(wide[mask])) if mask.sum()>=128 else None
    # High-frequency diagonal residuals in low-contrast, dark 8x8 blocks.
    h,w=(n//8*8 for n in y.shape)
    blocks=y[:h,:w].reshape(h//8,8,w//8,8).transpose(0,2,1,3).reshape(-1,8,8)
    means=blocks.mean((1,2))
    smooth=blocks[(means>=12)&(means<=80)&(np.ptp(blocks,axis=(1,2))<48)]
    residual=(smooth[:,1:,1:]+smooth[:,:-1,:-1]-smooth[:,1:,:-1]-smooth[:,:-1,1:])*.5
    return dict(response=round(ratio,3) if ratio else None,
                peak=round(float(np.percentile(edges,90)),3) if edges.size>=24 else None,
                edges=int(edges.size),
                dark=len(smooth),grain=round(float(np.median(np.std(residual,axis=(1,2)))),2) if len(smooth)>=8 else None,
                blacks=round(float(np.mean(y<=8)),3),whites=round(float(np.mean(y>=247)),3))

def hints(s):
    # Tuned by eye on one set of 33-megapixel exports. These are requests for inspection only.
    flags=[]
    if s['response'] is None or s['peak'] is None or s['edges']<100:
        flags.append('Few edges')
    elif s['peak']<=.47 or (s['response']<=1.55 and s['peak']<=.55):
        flags.append('Focus')
    if s['grain'] is not None and s['grain']>=3.6:
        flags.append('Grain')
    if s['blacks']>=.15:flags.append('Deep shade')
    if s['whites']>=.15:flags.append('Bright tones')
    return flags

def repeated(samples):
    labels=[hints(s) for s in samples]
    return [flag for flag in ('Focus','Grain','Deep shade','Bright tones')
            if sum(flag in row for row in labels)>=2]

def sample(im,point):
    return measure(crop(im,point,224,160))

def scan(folder,review):
    reviews=json.loads(review.read_bytes())
    byid={r['copy']:r for r in reviews}
    if len(byid)!=len(reviews):raise ValueError('Duplicate review')
    result=[]
    for row in exports(folder):
        r=byid[int(row['Lightroom ID'])]
        if row['SHA256']!=r['sha256'] or row['Original stem']!=r['source']:raise ValueError('Wrong review')
        if len(set(map(tuple,r['regions'])))<3:raise ValueError('Need at least three detail points')
        with inspect(row,folder) as im:
            if im.width<224 or im.height<160:raise ValueError('Export too small')
            samples=[sample(im,p) for p in r['regions']]
        result.append(dict(source=r['source'],copy=r['copy'],sha256=r['sha256'],regions=r['regions'],samples=samples))
    return result

if __name__=='__main__':
    import sys
    folder,review,dest=map(Path,sys.argv[1:])
    data=scan(folder,review)
    with dest.open('x',encoding='utf8') as out:json.dump(data,out,indent=2)
