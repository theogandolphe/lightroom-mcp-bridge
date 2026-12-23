"""Compare camera sequences. Editorial choices never enter the automatic ranking."""
from collections import defaultdict
from pathlib import Path
import json
import numpy as np
from PIL import Image

def feature(path,orientation):
    with Image.open(path) as im:
        im.draft('RGB',(160,160))
        tile=im.rotate({1:0,3:180,6:270,8:90}[orientation],expand=True).resize((12,12))
        return np.asarray(tile,dtype=float)/255

def distance(a,b):
    return float(np.mean(np.abs(a-b)))

def board_pose(x):
    """Board position relative to the nearest person, independent of framing."""
    people=[t['box'] for t in x['targets'] if t['kind']=='Person']
    for t in x['targets']:
        if t['kind']!='Board' or not people:continue
        l,u,r,d=t['box']
        cx,cy=(l+r)/2,(u+d)/2
        a,b,c,e=min(people,key=lambda p:(cx-(p[0]+p[2])/2)**2+(cy-(p[1]+p[3])/2)**2)
        if not a-(c-a)<cx<c+(c-a) or not b<cy<e+.35*(e-b) or d-u>e-b:continue
        return np.array([(cy-b)/(e-b),(r-l)/(r-l+d-u)])
    return None

def family(frames):
    roles={x['genre'] for x in frames}
    if 'Group' in roles:return 'Group'
    if 'Portrait' in roles:return 'Portrait'
    if roles.intersection(('Action','Possible action')):return 'Action'
    if 'Documentary' in roles:return 'Documentary'
    return 'Place'

def quality(x,role):
    m=x['metrics']
    targets=x['targets']
    penalties={'Motion risk':.22,'Focus':.30,'Shadow noise risk':.09,'Limited edge evidence':.10,
               'Bright tones':.06,'Highlight check':.08,'Alignment':.04,'Perspective':.04}
    value=-sum(penalties.get(w,0) for w in x['warnings'])
    reasons=[]
    if x['status']=='Reserve':return None,['Reserve']
    if x['prior'] and 'F' in x['prior']['limits']:value-=.26
    if role=='Group':
        value+=min(8,m['people'])*.035+min(8,m['faces'])*.055
        reasons.append(str(m['people'])+' people detected')
    elif role=='Portrait' and m['faces']:
        value+=.16
        reasons.append('Face located')
    elif role=='Action' and m['board']:
        value+=.13
        reasons.append('Board cue')
    elif role=='Documentary' and m['people']>=2:
        value+=.1
        reasons.append('Multiple figures')
    if m['box']:
        l,t,r,b=m['box']
        if min(l,t,1-r,1-b)>.05:
            value+=.08
            reasons.append('Clear margins')
        if role=='Action' and m['subject'] is not None and abs(m['subject']-m['surround'])>38:
            value+=.09
            reasons.append('Distinct outline')
    detail=next((t['detail'] for t in targets if 'detail' in t),{})
    if detail.get('peak') and detail['edges']>=100:
        value+=min(detail['peak'],.9)*.15
    return value,reasons

def texture_edge(gray):
    # Silhouettes over glittering water. Require texture on both sides and a
    # quiet band above. This cannot establish physical altitude or distance.
    h,w=gray.shape
    if h<400 or w<400:return None
    gradient=np.abs(np.diff(gray.astype(np.float32),axis=1))
    strips=np.array_split(gradient,40)
    values=np.array([[part.mean() for part in np.array_split(strip,8,axis=1)] for strip in strips])
    for i in range(18,36):
        good=(values[i-5:i-1].max(axis=0)<1.2)&(values[i:i+4].min(axis=0)>1.6)
        if good.sum()>=6 and np.median(values[i:])>3:return (i-.5)/40
    return None


def clearance(frame,path):
    if (frame['genre']!='Action' or frame['idea']['role']!='Silhouette' or
        frame['status']=='Reserve' or frame['orientation']!=1):return None
    people=[t['box'] for t in frame['targets'] if t['kind']=='Person']
    boards=[t['box'] for t in frame['targets'] if t['kind']=='Board' and t['score']>=.25]
    if len(people)!=1 or len(boards)!=1 or board_pose(frame) is None:return None
    with Image.open(path) as im:edge=texture_edge(np.asarray(im.convert('L')))
    bottom=max(people[0][3],boards[0][3])
    if edge is None or edge-bottom<.08:return None
    return round(edge-bottom,3)


def propose(frames,tiles,gaps=None):
    role=family(frames)
    scores=[quality(x,role) for x in frames]
    if role=='Action' and gaps:
        for i,gap in enumerate(gaps):
            score,reasons=scores[i]
            if gap is None or score is None:continue
            reasons.append(f'{gap:.0%} of frame above textured band')
            if set(frames[i]['warnings']) & {'Motion risk','Focus','Limited edge evidence','Shadow noise risk'}:continue
            pose=board_pose(frames[i])
            raised=pose is not None and pose[0]<.7
            if raised:reasons.append('Raised board cue')
            scores[i]=(score+min(.08,gap*.35)+(.06 if raised else 0),reasons)
    order=sorted([i for i,(score,_) in enumerate(scores) if score is not None],key=lambda i:-scores[i][0])
    cuts=[i for i in range(1,len(frames)) if distance(tiles[i-1],tiles[i])>.22 or
          (frames[i]['orientation']>4)!=(frames[i-1]['orientation']>4)]
    inspect=[]
    for start,end in zip([0]+cuts,cuts+[len(frames)]):
        valid=[i for i in order if start<=i<end]
        if not valid:continue
        best=valid[0]
        inspect.append(best)
        if role in ('Group','Portrait','Documentary','Action') and len(valid)>1:
            base=board_pose(frames[best]) if role=='Action' else None
            def difference(i):
                pose=board_pose(frames[i]) if base is not None else None
                shift=np.linalg.norm(base-pose) if pose is not None else 0
                return distance(tiles[best],tiles[i])+.30*shift
            alt=max(valid[1:],key=difference)
            if difference(alt)-distance(tiles[best],tiles[alt])>.08:
                scores[alt][1].append('Change in board position')
            if role in ('Group','Portrait') or difference(alt)>.045:
                inspect.append(alt)
    return dict(role=role,inspect=inspect,breaks=cuts,reasons=[r for _,r in scores])

def build(dest,items,notes=()):
    groups=defaultdict(list)
    bykey={}
    for x in items:
        if x['key'] in bykey:raise ValueError('Duplicate source')
        bykey[x['key']]=x
        groups[x['session'],x['sequence']].append(x)
    bursts=[v for v in groups.values() if len(v)>1]
    known={tuple(x['key'] for x in v) for v in bursts}
    table={}
    extras=[]
    for note in notes:
        ids=tuple(note['keys'])
        if len(set(ids))!=len(ids) or len(ids)<2:raise ValueError('Invalid comparison')
        if not set(ids)<=bykey.keys():continue
        if ids in table:raise ValueError('Duplicate comparison')
        table[ids]=note
        if note['title'] and ids not in known:extras.append([bykey[k] for k in ids])
    rows=[]
    for frames in bursts+extras:
        note=table.pop(tuple(x['key'] for x in frames),None)
        tiles=[feature(dest/'v1'/(x['key']+'.jpg'),x['orientation']) for x in frames]
        gaps=[clearance(x,dest/'v1'/(x['key']+'.jpg')) for x in frames] if family(frames)=='Action' else None
        row=propose(frames,tiles,gaps)
        choices=note['choices'] if note else []
        eligible={x['label'] for x in frames if x['status']!='Reserve'}
        if not set(choices)<=eligible or len(choices)!=len(set(choices)):raise ValueError('Invalid choice')
        row.update(title=(note and note['title']) or 'Sequence '+str(frames[0]['sequence']),
                   reason=note['reason'] if note else '',choices=choices,
                   frames=[dict(label=x['label'],key=x['key'],orientation=x['orientation'],status=x['status'],
                                grade=x['prior']['grade'] if x['prior'] else '',warnings=x['warnings']) for x in frames])
        rows.append(row)
    if table:raise ValueError('Changed sequence membership')
    payload=json.dumps(rows).replace('<',r'\u003c')
    html=Path(__file__).with_name('moments.html').read_text(encoding='utf8')
    for name,content in [('Moments.html',html.replace('/*DATA*/',payload)),('moments.json',payload)]:
        tmp=dest/(name+'.tmp')
        tmp.write_text(content,encoding='utf8')
        tmp.replace(dest/name)
    return rows
