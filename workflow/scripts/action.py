"""Conservative movement studies using adjacent, verified camera previews."""
from datetime import datetime
from pathlib import Path
from statistics import median
from composition import direction, landscape


def level(x, image):
    segments=x['guides']['horizontal']
    edge=landscape(image)['boundary']
    if not edge or len(segments)<2:return None
    angle=edge[0]['angle']
    if abs(angle)>2 or any(abs(s['angle']-angle)>.6 for s in segments):return None
    if any(abs(sum(s['xy'][1::2])-sum(edge[0]['xy'][1::2]))>.09 for s in segments):return None
    return angle


def travel(album,evidence,key,model):
    from scout import capture
    x=evidence[key]
    if sum(t['kind']=='Person' for t in x['targets'])!=1 or x['orientation']!=1:return None
    drift=direction(album,key,model)
    if not drift or drift['matches']<8:return None
    rows=[r for r in album['rows'] if r['label'] in (drift['start'],drift['end'])]
    if len(rows)!=2 or len({r['session'] for r in rows})!=1:return None
    times=[datetime.strptime(r['time'],'%Y:%m:%d %H:%M:%S') for r in rows if r.get('time')]
    if len(times)!=2 or not 0<=(times[1]-times[0]).total_seconds()<=1:return None
    angles=[]
    for row in rows:
        item=evidence[row['key']]
        if row['orientation']!=1 or not x['meta']['mm'] or item['meta']['mm']!=x['meta']['mm']:return None
        im,_=capture(Path(album['root']),row)
        with im:angle=level(item,im)
        if angle is None:return None
        angles.append(angle)
    if abs(angles[0]-angles[1])>.35:return None
    return dict(drift,angle=median(angles))


def lead_crop(x):
    data=x['travel']
    boxes=[t['box'] for t in x['targets'] if 'box' in t]
    person=next(t['box'] for t in x['targets'] if t['kind']=='Person')
    center=(person[0]+person[2])/2
    right=data['direction']=='right'
    place=.41 if right else .59
    # The bridge fits the largest rectangle around the requested placement.
    # Budget for rotation and protect space beyond detections for wing and foil.
    width=.94*min(center/place,(1-center)/(1-place))
    if width<.68 or abs(center-place)<.045:return None
    for l,t,r,b in boxes:
        if min(place+(l-center)/width,1-place-(r-center)/width)<.12:return None
        if min(t,b,1-b)<.5-.31*width:return None
    # The bridge accepts Lightroom slider angle, opposite to displayed slope.
    return dict(angle=-data['angle'],ratio='original',scale=.99,
                subject=dict(x=round(center,4),y=.5),place=dict(x=place,y=.5))


def verify(paths,side,model):
    from PIL import Image
    from composition import analyze
    measurements=[]
    for path in paths:
        with Image.open(path) as im:frame=analyze(im,model)
        if not frame['boundary'] or not frame['anchor'] or not any(t['label']=='Board' for t in frame['boxes']):
            return 'Review','Confirm the horizon, rider and board manually.'
        l,_,r,_=frame['anchor']
        ahead=1-r if side=='right' else l
        angle=frame['boundary'][0]['angle']
        measurements.append((ahead,angle))
    (a,u),(b,v)=measurements
    summary=f'Room {side} of rider {a:.0%} to {b:.0%}. Horizon {u:+.2f}° to {v:+.2f}°.'
    if abs(v)>.4 or abs(v)>abs(u)+.1 or b<.48 or b<a+.04:
        return 'Review',summary+' Hold the crop.'
    return 'Review',summary+' Check wing, foil, wake and native detail.'
