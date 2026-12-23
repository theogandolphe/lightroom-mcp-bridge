"""Screen verified final JPEGs or ungraded previews for distractions. Never edits pixels."""
from pathlib import Path
import argparse,io,json
from PIL import Image
import numpy as np
from composition import cv2
from subjects import Detector
from graded_album import read,digest
from refinement import defects


def distractions(gray,subjects):
    h,w=gray.shape
    boxes=[b for _,b in subjects]
    findings=[]
    def mark(kind,u,v,r,strength):
        findings.append(dict(kind=kind,x=round(float(u/w),5),y=round(float(v/h),5),
                             radius=round(float(r/w),5),score=round(float(strength),2)))
    # Reuse the proof detector in its original 1800px working space.
    for s in defects(gray,boxes):
        x,y,r=round(s['x']*w),round(s['y']*h),round(s['size']*w/2)
        area=gray[y-r:y+r,x-r:x+r]
        yy,xx=np.ogrid[-r:r,-r:r]
        dist=(xx**2+yy**2)/r**2
        ring=area[(dist>.65)&(dist<1)]
        center=area[dist<.18]
        depth=np.median(ring)-np.median(center)
        if depth>=4 and depth>2*ring.std() and np.mean(abs(np.diff(area,axis=0)))<1.4:
            mark('Dark mark',x,y,r,depth)
    # Treat light on water as a field of glints when the surrounding area also sparkles.
    _,_,stats,_=cv2.connectedComponentsWithStats(np.uint8(gray>=244))
    for x,y,a,b,area in stats[1:]:
        if area<.00038*w*h or area>.018*w*h or area<.27*a*b:continue
        u,v=x+a/2,y+b/2
        if any(x<right*w and x+a>left*w and y<bottom*h and y+b>top*h for left,top,right,bottom in boxes):continue
        r=int(max(a,b)*1.7)
        local=gray[max(0,int(v)-r):int(v)+r,max(0,int(u)-r):int(u)+r]
        if np.count_nonzero(local>=244)>area*1.35 or np.mean(local>222)>.18:continue
        contrast=244-float(np.median(local))
        if contrast>=95:mark('Bright patch',u,v,max(a,b)*.65,contrast*np.sqrt(area/(w*h)))
    faces=[b for k,b in subjects if k=='Face']
    if faces:
        raw=cv2.createLineSegmentDetector().detect(np.uint8(gray))[0]
        for l,t,r,b in faces:
            cx,cy=(l+r)*w/2,t*h
            if (r-l)*w<40:continue
            for x,y,u,v in ([] if raw is None else raw.reshape(-1,4)):
                if y>v:x,y,u,v=u,v,x,y
                if v-y<.1*h or abs(u-x)>.55*(v-y):continue
                if abs(v-cy)>.4*(b-t)*h or y>cy-.08*h:continue
                if abs(u+(cy-v)*(u-x)/(v-y)-cx)<.53*(r-l)*w:
                    mark('Line at head',cx,cy,(r-l)*w*.72,(v-y)/h)
                    break
    return sorted(findings,key=lambda f:(f['kind'],-f['score']))


def measure(data,orientation,model):
    with Image.open(io.BytesIO(data)) as im:
        im.draft('RGB',(1350,900))
        view=im.convert('RGB').rotate({1:0,3:180,6:270,8:90}[orientation],expand=True)
    boxes=[(k,b) for k,s,b,_ in model.detect(view) if s>={'Face':.78,'Person':.36,'Board':.22}[k]]
    gray=np.asarray(view.convert('L').resize((1800,round(view.height*1800/view.width))),np.float32)
    return distractions(gray,boxes)


def scan(root,out,sessions):
    if sessions:
        album=read(root/'sources.json')
        plan=read(root/'scout/judgment.json')
        if digest((root/'sources.json').read_bytes())!=plan['sources']:raise ValueError('Changed inventory')
        ungraded={x['key'] for x in plan['rows'] if not x['grade'] and x['session'] in sessions}
        sources=[(r['label'],'scout/v1/'+r['key']+'.jpg',r['preview_sha256'],r['orientation'])
                 for r in album['rows'] if r['key'] in ungraded]
    else:
        sources=[(r['source'],r['file'],r['sha256'],1) for r in read(root/'Manifest.json')]
    model=Detector()
    rows=[]
    for label,name,sha,orientation in sources:
        path=(root/name).resolve()
        if not path.is_relative_to(root.resolve()):raise ValueError('Outside album')
        data=path.read_bytes()
        if digest(data)!=sha:raise ValueError('Changed image '+label)
        findings=measure(data,orientation,model)
        rows.append(dict(label=label,url=path.as_uri(),sha256=sha,orientation=orientation,findings=findings))
        if findings:print(label,[f['kind'] for f in findings][:6],flush=True)
    out.mkdir(parents=True,exist_ok=True)
    (out/'audit.json').write_text(json.dumps(dict(previews=bool(sessions),rows=rows)),encoding='utf8')



def publish(out,studies=None):
    data=read(out/'audit.json')
    indexed={r['label']:r for r in data['rows']}
    if studies:
        for item in read(studies):
            row=indexed[item['label']]
            path=Path(item['file']).resolve()
            if data['previews'] or row['sha256']!=item['before'] or digest(path.read_bytes())!=item['after']:
                raise ValueError('Changed comparison')
            with Image.open(path) as im:
                if list(im.size)!=item['size']:raise ValueError('Unexpected export size')
            row.update(trial=path.as_uri(),note=item['note'],regions=item['regions'])
    template=Path(__file__).with_suffix('.html').read_text(encoding='utf8')
    html=template.replace('/*DATA*/',json.dumps(data).replace('<',r'\u003c'))
    (out/'Inspection.html').write_text(html,encoding='utf8')


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('root',type=Path)
    parser.add_argument('out',type=Path)
    parser.add_argument('--sessions',type=int,nargs='+')
    parser.add_argument('--studies',type=Path)
    args=parser.parse_args()
    scan(args.root,args.out,args.sessions)
    publish(args.out,args.studies)
