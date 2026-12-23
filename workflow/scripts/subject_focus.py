"""Independent proposals for the main subject in full-resolution exports."""
import json
from PIL import Image
import numpy as np
from focus import EXTRA
from detail import sample
from subjects import suppress

def proposals(im,model):
    result=[]
    size=np.array(im.size)
    for zoom in (1,.45):
        origin=np.rint(size*(1-zoom)/2).astype(int)
        with im.crop((*origin,*(size-origin))) as tile:
            for kind,s,b,eyes in model.detect(tile,extra=EXTRA):
                if s<(.78 if kind=='Face' else .24):continue
                if zoom<1 and (min(b)<.015 or max(b)>.985):continue
                def remap(pts):return (pts*tile.size+origin)/size
                result.append((kind,s,remap(b.reshape(2,2)).flatten(),remap(eyes) if eyes is not None else None))
    return suppress(result)

def locate(im,model):
    objects=[]
    for kind,s,b,eyes in proposals(im,model)[:24]:
        x,y,u,v=b
        if max((u-x)*im.width,(v-y)*im.height)<80:continue
        pts=[]
        if eyes is not None:pts=[('Eyes',*eyes.mean(0))]
        else:
            anchors={'Person':[(.5,.13),(.5,.38),(.5,.77)],
                     'Boat':[(.3,.55),(.5,.55),(.7,.55)],
                     'Cat':[(.22,.25),(.5,.25),(.78,.25),(.5,.5)],
                     'Dog':[(.22,.25),(.5,.25),(.78,.25),(.5,.5)]}
            for fx,fy in anchors.get(kind,[(.5,.5)]):
                pts.append((kind,x+(u-x)*fx,y+(v-y)*fy))
        patches=[]
        for name,a,c in pts:
            pt=[a,c]
            if any(np.linalg.norm((np.array(pt)-t['point'])*im.size)<95 for t in patches):continue
            patches.append(dict(name=name,point=pt,**sample(im,pt)))
        objects.append(dict(kind=kind,score=round(s,3),box=b.tolist(),patches=patches))
    return objects

def cached(path,cache,model,sha):
    dest=cache/'subjects-v2'
    dest.mkdir(exist_ok=True,parents=True)
    out=dest/(sha+'.json')
    if not out.exists():
        with Image.open(path) as im:
            data=dict(objects=locate(im,model),size=im.size)
        temp=out.with_suffix('.tmp')
        temp.write_text(json.dumps(data))
        temp.replace(out)
    return json.loads(out.read_bytes())

def height(o):
    return o['box'][3]-o['box'][1]

def prominence(o):
    x,y,u,v=o['box']
    return (u-x)*(v-y)*o['score']/(1+3*((x+u-1)**2+(y+v-1)**2))

def assess(data):
    """Independent second look. A possible depth effect never clears a focus limit."""
    from focus import usable,weak
    objects=data['objects']
    people=sorted((o for o in objects if o['kind']=='Person' and o['score']>=.46),
                  key=prominence,reverse=True)
    def detail(o):
        return any(usable(t) and t['peak']>=.57 and t['response']>=1.65 for t in o['patches'])
    def soft(o):
        return sum(weak(t) for t in o['patches'])>=2
    def point(o):
        return o['patches'][0]['point']
    def result(kind,text,targets):
        return dict(kind=kind,text=text,targets=[dict(name=name,point=p) for name,p in targets])
    if people:
        lead=people[0]
        size=height(lead)
        peers=[o for o in people if height(o)>=.6*size]
        distant=[o for o in people if height(o)<.45*size and soft(o)]
        boards=[o for o in objects if o['kind']=='Board' and o['score']>=.35]
        if distant and size>.4 and all(detail(o) and not soft(o) for o in peers):
            return result('Possible depth separation',
                'The larger figures retain detail while a smaller figure is soft. Check which people carry the moment before judging focus.',
                [('Near figure',point(lead)),('Smaller figure',point(distant[0]))])
        if len(peers)>=3:
            return result('Group coverage','Several figures have similar scale. Check each face before accepting the group.',
                [('Figure '+str(i+1),point(o)) for i,o in enumerate(peers[:10])])
        boat=next((o for o in objects if o['kind']=='Boat' and o['score']>=.55 and
                   o['box'][3]<lead['box'][1] and height(o)>size and
                   o['box'][0]<lead['patches'][0]['point'][0]<o['box'][2]),None)
        if boat and size<.25:
            return result('Small figure below boat',
                'The boat and the smaller figure need separate checks. Water texture can hide softness around a distant figure.',
                [('Figure',point(lead)),('Boat',boat['patches'][1]['point'] if len(boat['patches'])>1 else point(boat))])
        if boards and size<.6:
            # A large wing can overlap the box around the athlete. Inspect the
            # opposite shoulder as well as the grip and the lower edge.
            x,y,u,v=lead['box']
            wing=max(boards,key=height)
            upper=point(lead)
            if height(wing)>.6*size:
                fraction=.75 if sum(wing['box'][::2])<x+u else .25
                upper=[x+fraction*(u-x),y+.13*size]
            elif size<.2:
                upper=[(x+u)/2,y+.32*size]
            return result('Athlete and equipment',
                'Check the head and body separately from the equipment. A crisp edge on the board or sail can dominate the measurement.',
                [('Upper body',upper),('Equipment',point(boards[0])),('Lower body',lead['patches'][-1]['point'])])
        if len(peers)==2:
            pair=sorted(peers,key=lambda o:o['box'][0])
            return result('Two figures',
                'Compare both figures. A softer expression may matter if the photograph depends on their exchange.',
                [('Left figure',point(pair[0])),('Right figure',point(pair[1]))])
        if len(peers)==1:
            a,b,c,d=lead['box']
            face=next((o for o in objects if o['kind']=='Face' and a<point(o)[0]<c and b<point(o)[1]<d),None)
            if face:
                return result('Face and clothing',
                    'Inspect the eyes before using hair, fabric or nearby edges as evidence of sharpness.',
                    [('Eyes',point(face)),('Torso',lead['patches'][min(1,len(lead['patches'])-1)]['point'])])
            if size>.45:
                return result('Gesture check',
                    'No confirmed face on the main figure. Check the gesture and clothing at full size.',
                    [('Upper body',point(lead)),('Body',lead['patches'][min(1,len(lead['patches'])-1)]['point'])])
    animals=[o for o in objects if o['kind'] in ('Cat','Dog') and o['score']>=.65]
    if animals:
        animal=max(animals,key=prominence)
        return result('Animal detail','Fur texture can look sharp when the eye is soft. Locate the eye or the intended point of focus manually.',
                      [('Area '+str(i+1),t['point']) for i,t in enumerate(animal['patches'])])
    return None
