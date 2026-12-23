"""Preview-only ranking with session-held-out evaluation and explicit review precedence."""
from pathlib import Path
import json
import numpy as np

GRADES=('Reserve','Album','Strong')
FIELDS=('faces','people','board','subject size','subject separation','exposure range','shadow level',
        'bright level','near black','near white','color','ISO','slow exposure','motion risk',
        'edge definition','edge count','shadow grain','focus warning','action','group','portrait','place')


def features(x):
    # Deliberately exclude filenames, marks, selection order, edits and all review metadata.
    m=x['metrics']
    l,t,r,b=m['box'] or [0]*4
    lo,mid,hi=m['tone']
    target=next((a['detail'] for a in x['targets'] if 'detail' in a),{})
    gap=0 if m['subject'] is None else abs(m['subject']-m['surround'])
    return [min(4,m['faces']),min(6,m['people']),int(m['board']),np.sqrt((r-l)*(b-t)),gap,
        hi-lo,lo,hi,min(10,m['black']),min(10,m['white']),m['colorful'],
        np.log2(x['meta']['iso'] or 100),np.log2(x['meta']['seconds'] or .01),
        int('Motion risk' in x['warnings']),target.get('peak') or .5,np.log1p(target.get('edges',0)),
        target.get('grain') or 0,int('Focus' in x['warnings']),
        int(x['genre'] in ('Action','Possible action')),int(x['genre']=='Group'),
        int(x['genre']=='Portrait'),int(x['genre']=='Landscape / place')]


def fit(x,y):
    center=x.mean(axis=0)
    scale=x.std(axis=0)
    scale[scale<1e-6]=1
    a=np.clip((x-center)/scale,-3,3)
    a=np.column_stack([a,np.ones(len(a))])
    w=np.zeros((a.shape[1],3))
    truth=np.eye(3)[y]
    for _ in range(450):
        v=a@w
        exp=np.exp(v-v.max(axis=1,keepdims=True))
        grad=a.T@(exp/exp.sum(axis=1,keepdims=True)-truth)/len(a)
        grad[:-1]+=.18*w[:-1]
        w-=.25*grad
    return dict(center=center.tolist(),scale=scale.tolist(),weights=w.tolist())


def predict(model,x):
    a=np.clip((x-model['center'])/model['scale'],-3,3)
    w=np.array(model['weights'])
    v=a@w[:-1]+w[-1]
    exp=np.exp(v-v.max(axis=1,keepdims=True))
    return exp/exp.sum(axis=1,keepdims=True),a*(w[:-1,2]-w[:-1,0])


def model_snapshot(items,album):
    # Preserve only numerical training inputs. Identify repeat previews for leakage control.
    bykey={r['key']:r for r in album['rows']}
    records=[]
    for x in items:
        g=(x.get('prior') or {}).get('grade')
        if g not in GRADES:continue
        src=bykey[x['key']]
        records.append([src['preview_sha256'],src['session'],GRADES.index(g),features(x)])
    if len(records)<60 or len({r[1] for r in records})<3:raise ValueError('Too few reviewed sessions')
    if len({r[0] for r in records})!=len(records):raise ValueError('Duplicate training preview')
    return dict(fields=list(FIELDS),grades=list(GRADES),examples=records,
                sessions={r['preview_sha256']:r['session'] for r in album['rows']})


def score(items,album,model):
    if model['fields']!=list(FIELDS) or model['grades']!=list(GRADES):raise ValueError('Incompatible model')
    source={r['key']:r['preview_sha256'] for r in album['rows']}
    return held_out(model,[source[r['key']] for r in items],np.array([features(t) for t in items],float))


def held_out(model,hashes,new):
    data=model['examples']
    x=np.array([r[3] for r in data],float)
    y=np.array([r[2] for r in data])
    sessions=np.array([r[1] for r in data])
    if any(model['sessions'].get(r[0])!=r[1] for r in data):raise ValueError('Training session mismatch')
    excluded=np.array([model['sessions'].get(h,-1) for h in hashes])
    scores=np.zeros((len(new),3))
    weights=np.zeros_like(new)
    for i in set(excluded):
        use=sessions!=i
        if set(y[use])!={0,1,2}:raise ValueError('Insufficient grade coverage')
        scores[excluded==i],weights[excluded==i]=predict(fit(x[use],y[use]),new[excluded==i])
    return scores,weights


def evaluate(model):
    data=model['examples']
    scores,_=held_out(model,[r[0] for r in data],np.array([r[3] for r in data],float))
    y=np.array([r[2] for r in data])
    matrix=np.zeros((3,3),int)
    np.add.at(matrix,(y,scores.argmax(axis=1)),1)
    top=y[np.argsort(-scores[:,2])[:30]]
    return dict(n=len(data),matrix=matrix.tolist(),strong=int(sum(y==2)),topStrong=int(sum(top==2)),
                reserve=int(sum(y==0)),found=int(matrix[0,0]),sessions=len(set(r[1] for r in data)))


def cue(x):
    from moments import board_pose
    m=x['metrics']
    p=board_pose(x)
    if x['genre']=='Action' and m['people']==1 and p is not None and p[0]<.7:
        return 'Raised board. Inspect the hand, board edge and space beneath the rider.'
    if x['genre']=='Action' and m['subject'] is not None and m['surround']-m['subject']>42 and m['tone'][0]>32:
        return 'Backlit outline. Check separation of limbs and equipment.'
    return ''


def risk(x):
    warnings=set(x['warnings'])
    prior=x.get('prior') or {}
    signals=set(prior.get('signals',[]))
    if {'Grain','Focus'}<=signals:return 'Repeated focus and grain warnings in the earlier export.'
    if {'Motion risk','Shadow noise risk'}<=warnings:return 'Slow action exposure with noisy shadows. Check the rider at full size.'
    if 'Focus' in warnings or 'Limited edge evidence' in warnings:return 'Confirm the subject is in focus at full size.'
    if warnings & {'Alignment','Perspective'}:return 'Check the horizon, verticals and all four edges.'
    if 'Highlight check' in warnings:return 'Check bright areas for lost detail in the RAW.'
    if x['genre']=='Possible action':return 'Confirm there is a visible athlete before ranking the action.'
    if warnings & {'Shadow noise risk','Grain'}:return 'Inspect shadow grain before applying fill.'
    if warnings & {'Bright background','Dark subject'}:return 'Compare the subject with its surroundings before adding fill.'
    if 'Motion risk' in warnings:return 'Check whether motion blur affects the subject.'
    return ''


def rank(items,plan,scores,weights):
    tasks={r['key']:r for r in plan['rows']}
    required={k for c in plan['coverage'] if c['confirmed'] for k in c['keys']}
    rows=[]
    for x,s,w in zip(items,scores,weights,strict=True):
        t=tasks[x['key']]
        prior=(x.get('prior') or {}).get('grade')
        known=t['grade'] or t.get('earlier') or prior
        check=risk(x)
        detail=x.get('detailCheck','')
        line=x.get('line')
        framing=[]
        if line and abs(line['angle'])>=.8:
            direction='down' if line['angle']>0 else 'up'
            framing.append(f"Possible waterline slopes {direction} {abs(line['angle'])}° to the right. Verify before rotating.")
        if line and line['zone']:
            framing.append(f"Background boundary crosses the estimated {line['zone']} area.")
        if x.get('compare'):framing.append(f"Compare {x['compare']} for more separation.")
        moment=cue(x)
        group=x['genre']=='Group' or x['key'] in required
        factor=[('+' if w[i]>0 else '−')+' '+FIELDS[i] for i in np.argsort(-abs(w))[:3] if abs(w[i])>.025]
        if t['held'] or known=='Reserve':route='Hold'
        elif t['mark'].startswith('Check'):route='Inspect'
        elif known in ('Album','Strong','Hero'):route='Reviewed'
        elif group:route='Coverage'
        elif detail or framing or check or s[0]>=.3:route='Inspect'
        else:route='Album'
        if not check and s[0]>=.3:check='Similar preview measurements often needed a closer look.'
        rows.append(dict(label=x['label'],key=x['key'],genre=x['genre'],session=x['session'],sequence=x['sequence'],
                         orientation=x['orientation'],route=route,grade=known or '',coverage=group,check=check,
                         detail=detail,line=line,framing=' '.join(framing),compare=x.get('compare'),camera=x.get('cameraSize'),
                         cue=moment,drivers=factor,strong=float(s[2]),reserve=float(s[0]),
                         reason=t['reason'],mark=t['mark'],first=t['first']))
    # Compare within photographic genres. A burst gets one first look, never a block of near duplicates.
    seen=set()
    for genre in sorted(set(r['genre'] for r in rows)):
        pool=[r for r in rows if r['genre']==genre and r['route']=='Album']
        ordered=sorted(pool,key=lambda r:(bool(r['cue']),r['strong']+.04*r['first']),reverse=True)
        count=0
        for r in ordered:
            key=(r['session'],r['sequence'])
            if key in seen:continue
            count+=1
            if r['cue'] or (count<=max(1,round(len(pool)*.15)) and r['strong']>=.15):
                seen.add(key)
                r['genreRank']=count
                r['route']='Creative review'
    return sorted(rows,key=lambda r:(['Creative review','Coverage','Inspect','Album','Reviewed','Hold'].index(r['route']),
                    r.get('genreRank',0),not r['cue'],not r['detail'] if r['route']=='Inspect' else False,
                    -r['strong'] if r['route']!='Inspect' else -r['reserve']))


def publish(dest,items,album,plan,model):
    from sightline import attach
    attach(dest,items)
    rows=rank(items,plan,*score(items,album,model))
    payload=json.dumps(dict(rows=rows,evaluation=evaluate(model),run=plan['run'],sources=plan['sources']),
                       allow_nan=False).replace('<',r'\u003c')
    template=Path(__file__).with_suffix('.html').read_text(encoding='utf8')
    for name,body in [('judgment.json',payload),('Judgment.html',template.replace('/*DATA*/',payload))]:
        path=dest/name
        tmp=path.with_suffix('.tmp'+path.suffix)
        tmp.write_text(body,encoding='utf8')
        tmp.replace(path)


if __name__=='__main__':
    import argparse
    from graded_album import read
    cli=argparse.ArgumentParser(description='Freeze historical preview examples from a scanned shoot.')
    cli.add_argument('folder',type=Path)
    cli.add_argument('output',type=Path)
    args=cli.parse_args()
    data=model_snapshot(read(args.folder/'scout/review.json'),read(args.folder/'sources.json'))
    print(evaluate(data))
    args.output.parent.mkdir(parents=True,exist_ok=True)
    with args.output.open('x',encoding='utf8') as fp:
        json.dump(data,fp,separators=(',',':'),allow_nan=False)
