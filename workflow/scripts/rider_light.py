"""Local fill on an uncropped, single-rider proof. All samples use fixed coordinates."""
import numpy as np
from PIL import Image


def regions(x,path):
    l,t,r,b=next(q['box'] for q in x['targets'] if q['kind']=='Person')
    with Image.open(path) as im:
        y=np.asarray(im.convert('L'),dtype=np.float32)
    h,w=y.shape
    v,u=np.ogrid[:h,:w]
    dx=np.maximum(l-u/w,u/w-r)
    band=(v/h>t)&(v/h<b)
    inside=band&(dx<0)
    nearby=band&(dx>.03)&(dx<.23)
    return y,inside,nearby


def fill(x,p):
    m=p['metrics']
    if (m['people']!=1 or x['idea']['role']=='Silhouette' or m['subject'] is None or
        sum(t['kind']=='Person' for t in x['targets'])!=1):return None
    y,inside,nearby=regions(x,p['path'])
    if min(inside.sum(),nearby.sum())<1000:return None
    dark=float(np.percentile(y[inside],15))
    gap=float(np.median(y[nearby]))-dark
    if gap<12 or dark>95:return None
    cap=.21 if 'Shadow noise risk' in x['warnings'] else .29
    gain=round(min(cap,.075+gap/470),2)
    return dict(kind='subject',name='Rider shaded tones',
                intersect=dict(kind='luminance',range={'from':0,'to':round(min(.46,.26+dark/350),2)},smoothness=.24),
                set=dict(exposure=gain,shadows=round(gain*40),highlights=-4))


def audit(x,a,b):
    y,inside,nearby=regions(x,a)
    z,_,_=regions(x,b)
    if y.shape!=z.shape:return 'Hold for review. Different proof dimensions.'
    change=z-y
    dark=inside&(y<=np.percentile(y[inside],30))
    bright=y>=max(150,np.percentile(y,95))
    lift=np.median(change[dark])
    water=np.percentile(abs(change[nearby]),99)
    highlight=np.percentile(abs(change[bright]),99) if bright.sum()>=100 else None
    report=f'Dark rider area {lift:+.1f} levels. Nearby change at the 99th percentile {water:.1f}'
    if highlight is not None:report+=f', bright areas {highlight:.1f}'
    report+=' (0–255). '
    if (lift<1 or lift>12 or water>3 or highlight is None or highlight>4 or
        np.median(z[dark])>=np.median(z[nearby])-8):
        return report+'Hold for visual review of fill and spill.'
    return report+'Inspect the rim light and shadow noise at full size.'
