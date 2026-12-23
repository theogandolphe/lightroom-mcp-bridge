"""Read-only camera-preview review for Fieldroom projects."""
import hashlib,io,json,sys
from pathlib import Path
import tifffile
from PIL import Image
from creative import measure,strategy
from collections import Counter
from subjects import Detector
from detail import sample,hints,repeated
from focus import evidence,compare
from subject_focus import assess,cached
from composition import lines,guides
import numpy as np

def read(path):return json.loads(path.read_bytes())

def capture(root,row):
    path=(root/row['path']).resolve()
    if not path.is_relative_to(root):raise ValueError('Outside shoot')
    stat=path.stat()
    if stat.st_size!=row['size'] or str(stat.st_mtime_ns//1000000)!=row['mtime']:
        raise ValueError('Source changed '+row['label'])
    with path.open('rb') as f:
        f.seek(row['offset'])
        data=f.read(row['length'])
    if hashlib.sha256(data).hexdigest()!=row['preview_sha256']:raise ValueError('Preview changed')
    with tifffile.TiffFile(path) as raw:
        tag=raw.pages[0].tags.get(34665)
        exif=tag.value if tag else {}
    def ratio(k):
        a,b=exif.get(k,(0,1))
        return a/b if b else 0
    with Image.open(io.BytesIO(data)) as im:
        oriented=im.rotate({1:0,3:180,6:270,8:90}[row['orientation']],expand=True)
    return oriented,dict(seconds=ratio('ExposureTime'),mm=ratio('FocalLength'),iso=exif.get('ISOSpeedRatings'))

def analyze(im,model):
    boxes=model.detect(im)
    m=measure(im,boxes)
    points=[]
    for kind,score,b,eyes in boxes:
        if score<dict(Person=.43,Face=.8,Board=.2)[kind]:continue
        x,y,r,t=b
        pt=eyes.mean(axis=0).tolist() if eyes is not None else [(x+r)/2,y+(t-y)*.34]
        points.append(dict(kind=kind,score=round(score,3),box=b.tolist(),point=pt))
    points.sort(key=lambda p:(p['kind']!='Face',p['kind']=='Board',-p['score']))
    if not points:points=[dict(kind='Scene',point=[x,.5]) for x in (.5,.25,.75)]
    for p in points[:6]:p['detail']=sample(im,p['point'])
    return dict(metrics=m,targets=points,size=im.size)

def geometry(segments):
    result=guides(segments)
    # The absence of parallel uprights can itself merit a perspective check.
    upright=[s for s in segments if s['v'] and s['length']>=.09]
    left=[s for s in upright if max(s['xy'][::2])<.4]
    right=[s for s in upright if min(s['xy'][::2])>.6]
    result['diverging']=[]
    if left and right and len(upright)>=3 and not result['vertical']:
        if abs(left[0]['angle']-right[0]['angle'])>=2:
            result['diverging']=[left[0],right[0]]
    return result

def scan(folder):
    source=(folder/'sources.json').read_bytes()
    if hashlib.sha256(source).hexdigest()!=read(folder/'cut.json')['sources']:raise ValueError('Changed inventory')
    album=json.loads(source)
    root=Path(album['root']).resolve(strict=True)
    cache=folder/'scout'/'v1'
    cache.mkdir(parents=True,exist_ok=True)
    model=Detector()
    for i,row in enumerate(album['rows']):
        im,meta=capture(root,row)
        key=hashlib.sha256((row['path']+'|'+row['preview_sha256']).encode()).hexdigest()
        if row['key']!=key:raise ValueError('Wrong key')
        out=cache/(key+'.json')
        if not out.exists():
            result=dict(key=key,meta=meta,**analyze(im,model))
            tmp=out.with_suffix('.tmp')
            tmp.write_text(json.dumps(result))
            tmp.replace(out)
        evidence=read(out)
        if 'diverging' not in evidence.get('guides',{}):
            evidence['guides']=geometry(lines(im))
            tmp=out.with_suffix('.tmp')
            tmp.write_text(json.dumps(evidence))
            tmp.replace(out)
        im.close()
        if i%50==0:print(i+1,row['label'],flush=True)
    return album

def native_checks(path,review,cache,model):
    cache.mkdir(exist_ok=True,parents=True)
    out=cache/(review['sha256']+'.json')
    if not out.exists():
        with Image.open(path) as im:
            targets=model.locate(im)
            result=[dict(name=name,point=[x,y],flags=hints(sample(im,(x,y)))) for name,x,y,_ in targets]
        out.write_text(json.dumps(result))
    pts=read(out)
    review['automatic']=pts
    review['signals']=[k for k,n in Counter(w for t in pts for w in t['flags']).items()
                       if n>=2 and k in ('Focus','Grain','Deep shade','Bright tones')]
    review['focus']=compare(evidence(path,cache,model,review))
    review['subjectCheck']=assess(cached(path,cache,model,review['sha256']))

def portable_reviews(folder,cache):
    from trials import edition
    root,frames,rows=edition(folder)
    review_path=root/'review'/'review.json'
    from editorial import reviewed
    reviews=reviewed(rows,read(review_path)) if review_path.exists() else {}
    model=Detector()
    result={}
    for frame,row in zip(frames,rows,strict=True):
        path=(root/row['File']).resolve()
        if not path.is_relative_to(root.resolve()) or hashlib.sha256(path.read_bytes()).hexdigest()!=row['SHA256']:
            raise ValueError('Check project JPEG')
        copy=int(row['Lightroom ID'])
        review=reviews.get(copy,dict(grade='Pending',reason='Full export awaiting review.',regions=[],
                          source=frame['label'],copy=copy,sha256=row['SHA256'],limits=''))
        review['url']=path.as_uri()
        native_checks(path,review,cache,model)
        result[frame['key']]=review
    return result

def classify(a,nearby=False):
    m=a['metrics']
    people,faces=m['people'],m['faces']
    sport=m['board'] and people and faces<2 and people<=3
    if faces>=3 or people>=4:return 'Group'
    if sport:return 'Action'
    if nearby and not faces and people<2 and a['meta']['mm']>=150:return 'Possible action'
    if faces>=2 or people>=2:return 'Documentary'
    if faces and m['box'] and m['box'][2]-m['box'][0]>.065:return 'Portrait'
    if people or faces:return 'Documentary'
    return 'Landscape / place'

def advise(a,genre,prior=None):
    m=a['metrics']
    action=genre in ('Action','Possible action')
    gap=m['surround']-m['subject'] if m['subject'] is not None else 0
    backlit=action and gap>42 and not m['faces']
    role={'Landscape / place':'Place','Documentary':'People','Possible action':'Action'}.get(genre,genre)
    idea=strategy(m,'Silhouette' if backlit else role)
    samples=[t['detail'] for t in a['targets'] if 'detail' in t]
    warnings=repeated(samples)
    primary=hints(samples[0])
    if 'Focus' in primary and 'Focus' not in warnings:warnings.append('Focus')
    if 'Few edges' in primary:warnings.append('Limited edge evidence')
    if action and a['meta']['seconds']>1/1000:warnings.append('Motion risk')
    if (a['meta']['iso'] or 0)>=1600 and (m['tone'][0]<25 or gap>=30):warnings.append('Shadow noise risk')
    if a['guides'].get('diverging'):warnings.append('Perspective')
    elif any(group and abs(np.median([line['angle'] for line in group]))>=.6 for group in a['guides'].values()):
        warnings.append('Alignment')
    if gap>=30:warnings.append('Bright background')
    if m['subject'] is not None and m['subject']<16:warnings.append('Dark subject')
    if m['white']>3:warnings.append('Highlight check')
    if genre=='Possible action':
        idea.update(title='Check the neighboring action',trial='Confirm the subject and compare the frames on either side. Look for a small rider, a crest or a bystander before choosing a treatment.')
    elif backlit:
        idea.update(title='Compare silhouette and shadow detail',trial='Hold the bright background down first. Compare the outline with a modest local lift on the rider. Reject the lift if it reveals grain without useful detail.')
    elif genre=='Documentary' and m['people']>=2:
        idea.update(title='Follow the exchange',trial='Compare the gesture and expressions across frames. Reduce distracting color at the edges while keeping enough of the setting to explain the moment.')
    if genre=='Landscape / place':idea['check']='Check horizon, verticals, edges and dust. Confirm the main subject before applying a gradient.'
    if 'Perspective' in warnings:
        idea['check']='The two uprights disagree. Check the left and right edges with Guides. Compare a modest perspective correction before any rotation.'
    if prior and prior['grade']=='Reserve':status='Reserve'
    elif prior and prior['grade']=='Pending':status='Check detail'
    elif prior and prior['limits']:status='Known limits'
    elif prior:status='Reviewed'
    elif any(w in warnings for w in ('Motion risk','Focus','Grain','Limited edge evidence','Dark subject','Shadow noise risk')):status='Check detail'
    else:status='Unreviewed'
    if status=='Reserve':
        idea.update(title='Keep in Reserve',trial='Inspect the recorded limit before editing.',color='',check=prior['reason'])
    return dict(genre=genre,status=status,warnings=warnings,idea=idea,prior=prior)

def build(folder,album,previous):
    dest=folder/'scout'
    rows=album['rows']
    data=[read(dest/'v1'/(r['key']+'.json')) for r in rows]
    first=[classify(a) for a in data]
    result=[]
    for i,(r,a) in enumerate(zip(rows,data)):
        if r['key']!=a['key']:raise ValueError('Mismatched evidence')
        context=[j for j in range(max(0,i-4),min(len(rows),i+5)) if j!=i and rows[j]['session']==r['session']]
        nearby=sum(first[j]=='Action' for j in context)>=2
        item=advise(a,classify(a,nearby),previous.get(r['key']))
        item.update({k:r[k] for k in ('label','index','session','sequence','key','orientation')})
        item.update(meta=a['meta'],metrics=a['metrics'],targets=a['targets'],guides=a['guides'])
        result.append(item)
        # Preserve the embedded JPEG exactly. Show it separately from rendered edits.
        path=dest/'v1'/(r['key']+'.jpg')
        if not path.exists() or hashlib.sha256(path.read_bytes()).hexdigest()!=r['preview_sha256']:
            with (Path(album['root'])/r['path']).open('rb') as stream:
                stream.seek(r['offset'])
                raw=stream.read(r['length'])
            if hashlib.sha256(raw).hexdigest()!=r['preview_sha256']:raise ValueError('Changed preview')
            path.write_bytes(raw)
    from camera_detail import scan as full_detail
    full_detail(folder,album,result)
    payload=json.dumps(result,ensure_ascii=True).replace('<',r'\u003c')
    html=Path(__file__).with_name('scout.html').read_text(encoding='utf8')
    for name,content in [('review.json',payload),('Review.html',html.replace('/*DATA*/',payload))]:
        tmp=dest/(name+'.tmp')
        tmp.write_text(content,encoding='utf8')
        tmp.replace(dest/name)
    from moments import build as sequences
    # Optional: the editor's own comparisons, as [{title,keys,choices,reason}].
    notes=folder/'sequences.json'
    sequences(dest,result,read(notes) if notes.exists() else [])
    from editorial import build as editorial_plan
    editorial_plan(folder)
    print(Counter(x['genre'] for x in result),Counter(x['status'] for x in result))

if __name__=='__main__':
    folder=Path(sys.argv[1])
    album=scan(folder)
    previous={}
    name=album['slug']+'-'+read(folder/'cut.json')['revision']
    if (folder/'editions'/name/'Index.csv').exists():
        previous=portable_reviews(folder,folder/'scout'/'native')
    build(folder,album,previous)
