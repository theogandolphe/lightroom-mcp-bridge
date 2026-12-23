"""Compare local edge evidence at proposed subjects with separate scene patches."""
import json
import numpy as np
from PIL import Image
from detail import sample

EXTRA=((4,'Aircraft'),(8,'Boat'),(14,'Bird'),(15,'Cat'),(16,'Dog'))

def outside(pt,boxes,size):
    dx,dy=113/size[0],81/size[1]
    x,y=pt
    return dx<=x<=1-dx and dy<=y<=1-dy and all(
        x+dx<a or x-dx>c or y+dy<b or y-dy>d for a,b,c,d in boxes)

def collect(im,model,points):
    objects=model.detect(im,extra=EXTRA)
    boxes=[b for kind,s,b,_ in objects if s>=.2]
    subjects=[]
    def add(name,pt):
        if not any(abs((pt[0]-t['point'][0])*im.width)<80 and abs((pt[1]-t['point'][1])*im.height)<60 for t in subjects):
            subjects.append(dict(name=name,point=pt,**sample(im,pt)))
    for t in points:
        add(t['name'],t['point'])
    for kind,s,b,_ in objects:
        if s<.4 or kind in ('Person','Face','Board'):continue
        x,y,u,v=b
        if (u-x)*im.width<110:continue
        for fx in (.5,.25,.75):
            add(kind,[x+(u-x)*fx,y+(v-y)*(.38 if kind in ('Cat','Dog') else .5)])
    scene=[]
    for y in (.18,.35,.5,.65,.82):
        for x in (.12,.31,.5,.69,.88):
            if outside((x,y),boxes,im.size):
                scene.append(dict(name='Scene',point=[x,y],**sample(im,(x,y))))
    return dict(subjects=subjects,scene=scene)

def silhouette_point(im,point):
    """If a box center falls on bright water, seek the near edge of a dark band."""
    x,y=point
    if not .08<x<.92 or not .05<y<.95:return point
    cy=round(y*im.height)
    radius=max(5,round(.005*im.width))
    xs=[round((x+j*.01)*im.width) for j in range(-6,7)]
    levels=[float(np.median(np.asarray(im.crop((i-radius,cy-radius,i+radius,cy+radius)).convert('L')))) for i in xs]
    if levels[6]-min(levels)<40:return point
    threshold=min(levels)+.35*(levels[6]-min(levels))
    candidates=[j for j in range(1,12) if levels[j]<threshold and min(levels[j-1],levels[j+1])<threshold]
    if not candidates:return point
    k=min(candidates,key=lambda j:abs(j-6))
    return [xs[k]/im.width,y]

def evidence(path,cache,model,review):
    dest=cache/'focus-v1'
    dest.mkdir(exist_ok=True)
    out=dest/(review['sha256']+'.json')
    if not out.exists():
        with Image.open(path) as im:
            data=collect(im,model,review['automatic'])
        temp=out.with_suffix('.tmp')
        temp.write_text(json.dumps(data))
        temp.replace(out)
    data=json.loads(out.read_bytes())
    if any('board' in t['name'].lower() for t in data['subjects']):
        refined=dest/(review['sha256']+'-rider.json')
        if not refined.exists():
            with Image.open(path) as im:
                for t in data['subjects']:
                    if t['name'].startswith(('Upper body','Person')):
                        pt=silhouette_point(im,t['point'])
                        if pt!=t['point']:t.update(point=pt,**sample(im,pt))
            tmp=refined.with_suffix('.tmp')
            tmp.write_text(json.dumps(data))
            tmp.replace(refined)
        data=json.loads(refined.read_bytes())
    return data

def usable(t):
    return t['edges']>=80 and t['peak'] is not None and t['response'] is not None

def weak(t):
    return usable(t) and t['peak']<=.55 and t['response']<=1.55

def compare(data):
    """Choose inspection pairs without access to ratings, review points or filenames."""
    subjects=[t for t in data['subjects'] if usable(t)]
    if any(t['name'].startswith(('Face','Person','Upper body')) and .3<t['point'][0]<.7 for t in subjects):
        subjects=[t for t in subjects if t['name'].startswith('Face') or .2<t['point'][0]<.8]
    scene=[t for t in data['scene'] if usable(t)]
    soft=[t for t in subjects if weak(t)]
    # Prefer a face to equipment. Exceptionally weak single patches need scrutiny too.
    def priority(t):
        return (not t['name'].startswith('Face'),t['response'],t['peak'])
    # Use the second strongest patch to avoid overinterpreting a single glint.
    references=sorted(scene,key=lambda t:min(t['response']/1.55,t['peak']/.55),reverse=True)
    other=references[1] if len(references)>=2 else None
    flags=[]
    weaker=[t for t in subjects if other and t['response']<=1.8 and t['peak']<=.55
            and other['response']>=t['response']*1.2 and other['peak']>=t['peak']+.10]
    target=min(weaker or soft or subjects,key=priority,default=None)
    if weaker:
        flags.append('Sharper surroundings')
    if len(soft)>=2 or any(t['response']<1.42 or t['name'].startswith('Face') for t in soft):
        flags.append('Subject softness')
    if not data['subjects'] and len(scene)>=3 and sum(map(weak,scene))>=.65*len(scene):
        flags.append('Scene softness')
    return dict(target=target,other=other,flags=flags,subjects=len(subjects),scene=len(scene))
