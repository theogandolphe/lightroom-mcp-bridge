"""Estimate possible waterlines and subject overlap in original camera coordinates."""
import numpy as np

def waterline(gray):
    # Fit a continuous brightness step across the image, allowing gaps at rider and boat.
    h,w=gray.shape
    if h<96 or w<96:return None
    strips=gray[:,:w//48*48].reshape(h,48,-1).mean(2)
    smoothed=sum(strips[i:i+h-5] for i in range(6))/6
    delta=smoothed[7:]-smoothed[:-7]
    xs=np.arange(48)
    offsets=np.rint(np.tan(np.radians(np.arange(-5,5.01,.2)))[:,None]*w*((xs+.5)/48-.5)).astype(int)
    yy=np.arange(int(.12*h),int(.88*h),2)
    idx=yy[None,:,None]+offsets[:,None,:]-6
    valid=((idx>=0)&(idx<len(delta))).all(2)
    values=delta[idx.clip(0,len(delta)-1),xs]
    strength=np.clip(values,-24,24).mean(2)
    a,b=np.unravel_index(np.argmax(abs(strength)*valid),strength.shape)
    v=values[a,b]*np.sign(strength[a,b])
    return dict(angle=round(a*.2-5,1),y=round(yy[b]/h,3),support=int(sum(v>=5)),strength=round(abs(strength[a,b]),1))


def framing(x,line):
    if not line or line['support']<34 or line['strength']<10 or abs(line['angle'])>=5:return None
    people=[t['box'] for t in x['targets'] if t['kind']=='Person']
    if len(people)!=1:return None
    a,b,c,d=people[0]
    y=line['y']+((a+c)/2-.5)*np.tan(np.radians(line['angle']))*line['aspect']
    if d<=b:return None
    fraction=(y-b)/(d-b)
    zone=('head' if fraction<.22 else 'torso' if fraction<.6 else 'legs') if 0<=fraction<=1 else ''
    return dict(line,zone=zone,gap=round(float(y-d),3))


def detail_check(points,group):
    def weak(p):
        return p['edges']>=60 and p['peak'] is not None and p['peak']<.54 and p['response'] is not None and p['response']<1.55
    faces=[p for p in points if p['kind']=='Face']
    subjects=[p for p in points if p['kind']!='Scene']
    weak_faces=sum(weak(p) for p in faces)
    if group:
        if weak_faces:return f'Check {weak_faces} of {len(faces)} detected faces at full size. Confirm the rest individually.'
        return ''
    if weak_faces:return 'Check eye focus at full size. The camera JPEG shows weak facial detail.'
    weak_parts=list(dict.fromkeys(p['kind'].lower() for p in subjects if weak(p)))
    if len(weak_parts)>=2:return 'Weak edge detail in the camera JPEG at ' + ', '.join(weak_parts)+'. Check focus at full size.'
    return ''


def attach(dest,items):
    from PIL import Image
    import json
    cache=dest/'lines-v1'
    cache.mkdir(exist_ok=True)
    for x in items:
        key=x['key']
        path=dest/'camera-v1'/(key+'.json')
        record=json.loads(path.read_bytes()) if path.exists() else None
        if record:
            if record['key']!=key:raise ValueError('Wrong camera measurements')
            x['detailCheck']=detail_check(record['points'],x['genre']=='Group' or x['metrics']['people']>1)
            x['cameraSize']=record['size']
        if x['genre'] not in ('Action','Possible action') or x['metrics']['people']!=1:continue
        preview=dest/'v1'/(key+'.jpg')
        if not preview.is_file():continue
        out=cache/(key+'.json')
        if not out.exists():
            with Image.open(preview) as im:
                gray=np.rot90(np.asarray(im.convert('L')),{1:0,3:2,6:3,8:1}[x['orientation']])
                line=waterline(gray)
                if not line:continue
                line['aspect']=gray.shape[1]/gray.shape[0]
                tmp=out.with_suffix('.tmp')
                tmp.write_text(json.dumps(line))
                tmp.replace(out)
        x['line']=framing(x,json.loads(out.read_bytes()))
    bursts={}
    for x in items:
        if x.get('line'):bursts.setdefault((x['session'],x['sequence']),[]).append(x)
    for frames in bursts.values():
        for x in frames:
            if not x['line']['zone']:continue
            matches=[r for r in frames if r['line']['gap']>.03 and abs(r['line']['angle']-x['line']['angle'])<1]
            if matches:
                x['compare']=min(matches,key=lambda r:abs(r['index']-x['index']))['label']
