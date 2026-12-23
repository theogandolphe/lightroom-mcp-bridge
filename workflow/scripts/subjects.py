"""Local subject proposals for native inspection. No identity recognition."""
import hashlib, json, sys
from pathlib import Path
import numpy as np
from PIL import Image

HOME=Path(__file__).resolve().parents[1]/'.local'/'detectors'
MODELS={
    'face_detection_yunet/face_detection_yunet_2023mar.onnx':'8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4',
    'object_detection_yolox/object_detection_yolox_2022nov.onnx':'c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063'}

def weights(name,fetch=False):
    path=HOME/Path(name).name
    if fetch and not path.exists():
        from urllib.request import urlopen
        with urlopen('https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/'+name,timeout=60) as response:
            data=response.read(40000000)
        if hashlib.sha256(data).hexdigest()!=MODELS[name]:raise ValueError('Unexpected download')
        HOME.mkdir(exist_ok=True,parents=True)
        with path.open('xb') as f:f.write(data)
    if hashlib.sha256(path.read_bytes()).hexdigest()!=MODELS[name]:raise ValueError('Unexpected weights')
    return path

def overlap(a,b):
    w,h=np.maximum(0,np.minimum(a[2:],b[2:])-np.maximum(a[:2],b[:2]))
    return w*h/max(1e-9,np.prod(a[2:]-a[:2])+np.prod(b[2:]-b[:2])-w*h)

def suppress(rows):
    kept=[]
    for r in sorted(rows,key=lambda x:-x[1]):
        if not any(r[0]==p[0] and overlap(r[2],p[2])>.4 for p in kept):
            kept.append(r)
    return kept

class Detector:
    def __init__(self):
        import onnxruntime as ort
        options=ort.SessionOptions()
        options.intra_op_num_threads=4
        self.face,self.object=[ort.InferenceSession(str(weights(n)),options,providers=['CPUExecutionProvider']) for n in MODELS]
        grid=[]
        for stride in (8,16,32):
            n=640//stride
            grid.extend((x,y,stride) for y in range(n) for x in range(n))
        self.grid=np.array(grid,dtype=np.float32)

    def detect(self,im,faces=True,objects=True,extra=()):
        ratio=640/max(im.size)
        size=tuple(max(1,round(d*ratio)) for d in im.size)
        rgb=np.full((640,640,3),114,dtype=np.float32)
        rgb[:size[1],:size[0]]=im.resize(size,Image.Resampling.BILINEAR)
        scale=np.array(size)
        def blob(a):return np.ascontiguousarray(a.transpose(2,0,1)[None])
        rows=[]
        if objects:
            out=self.object.run(None,{'images':blob(rgb)})[0][0]
            for cls,name in [(0,'Person'),(36,'Board'),(37,'Board'),(31,'Board'),*extra]:
                scores=out[:,4]*out[:,5+cls]
                for i in np.flatnonzero(scores>.075):
                    x,y,s=self.grid[i]
                    center=(out[i,:2]+[x,y])*s
                    half=np.exp(out[i,2:4])*s/2
                    box=np.r_[(center-half)/scale,(center+half)/scale].clip(0,1)
                    if np.all(box[2:]>box[:2]):rows.append((name,float(scores[i]),box,None))
        if faces:
            out=self.face.run(None,{'input':blob(rgb[:,:,::-1])})
            cls,obj,boxes,points=[np.concatenate([a[0] for a in out[i:i+3]]) for i in (0,3,6,9)]
            scores=np.sqrt(cls[:,0].clip(0,1)*obj[:,0].clip(0,1))
            for i in np.flatnonzero(scores>.68):
                x,y,s=self.grid[i]
                center=(boxes[i,:2]+[x,y])*s
                half=np.exp(boxes[i,2:])*s/2
                box=np.r_[(center-half)/scale,(center+half)/scale].clip(0,1)
                eyes=(points[i,:4].reshape(2,2)+[x,y])*s/scale
                if np.all((eyes>0)&(eyes<1)):rows.append(('Face',float(scores[i]),box,eyes))
        return suppress(rows)

    def locate(self,im):
        rows=self.detect(im)
        people=[r for r in rows if r[0]=='Person' and r[1]>=.43]
        faces=[r for r in rows if r[0]=='Face' and r[1]>=.78]
        # Reinspect small subjects in their own context. Retain coordinates in export space.
        dims=np.array(im.size)
        for _,_,b,_ in people[:24]:
            span=(b[2:]-b[:2])*dims
            if max(span)<96 or max(span)>max(im.size)*.85:continue
            if any(covers(eye.mean(0),b) for _,_,_,eye in faces):continue
            upright=span[1]>span[0]*1.35
            center=b[:2]*dims+span*[.5,.20 if upright else .5]
            radius=max(span)*(.285 if upright else .60)
            origin=np.maximum(0,np.floor(center-radius)).astype(int)
            end=np.minimum(dims,np.ceil(center+radius)).astype(int)
            with im.crop(tuple(np.r_[origin,end])) as patch:
                for _,score,box,eyes in self.detect(patch,objects=False):
                    eyes=(eyes*(end-origin)+origin)/dims
                    if score<.78 or not covers(eyes.mean(0),b):continue
                    box=((box.reshape(2,2)*(end-origin)+origin)/dims).flatten()
                    faces.append(('Face',score,box,eyes))
        faces=suppress(faces)
        boards=[r for r in rows if r[0]=='Board' and r[1]>=.2 and any(near(r[2],p[2]) for p in people)]
        return propose(im.size,faces,people,boards)

def covers(x,b):
    offset=(x-b[:2])/(b[2:]-b[:2])
    return .08<offset[0]<.92 and 0<offset[1]<.85

def near(a,b):
    gap=np.maximum(a[:2]-b[2:],b[:2]-a[2:])
    return np.all(gap<.15*(b[2:]-b[:2]))

def propose(size,faces,people,boards):
    dims=np.array(size)
    points=[]
    def add(label,point,score):
        if np.all((point>0)&(point<1)):
            points.append([label,round(float(point[0]),7),round(float(point[1]),7),round(score,4)])
    for i,(_,s,b,eyes) in enumerate(sorted(faces,key=lambda r:r[2][0]),1):
        left,right=sorted(eyes,key=lambda p:p[0])
        if np.linalg.norm((left-right)*dims)>=140:
            add(f'Face {i} · left of frame',left,s)
            add(f'Face {i} · right of frame',right,s)
        else:add('Face '+str(i),eyes.mean(0),s)
    for i,(_,s,b,_) in enumerate(people[:24],1):
        covered=any(covers(e.mean(0),b) for _,_,_,e in faces)
        board=any(near(b,x[2]) for x in boards)
        if covered and not board:continue
        span=b[2:]-b[:2]
        if max(span*dims)<96:continue
        if not covered and span[1]*size[1]>span[0]*size[0]:
            add('Upper body '+str(i),b[:2]+span*[.5,.14],s)
        if board or not covered and len(people)<=3:
            add('Person '+str(i),b[:2]+span*[.5,.43],s)
    for i,(_,s,b,_) in enumerate(boards[:5],1):
        add(('Possible board ' if s<.5 else 'Board ')+str(i),(b[:2]+b[2:])/2,s)
    return points

def run(folder,dest):
    from native_sheets import exports,inspect
    detector=Detector()
    rows=exports(folder)
    if not rows:raise ValueError('Empty edition')
    items=[]
    for row in rows:
        with inspect(row,folder) as im:
            points=detector.locate(im)
        items.append(dict(copy=int(row['Lightroom ID']),source=row['Original stem'],sha256=row['SHA256'],points=points))
    with dest.open('x',encoding='utf8') as f:json.dump(items,f,indent=2)
    print(len(items),'frames,',sum(bool(x['points']) for x in items),'with suggestions')

if __name__=='__main__':
    if sys.argv[1:]==['install']:
        for name in MODELS:print(weights(name,True))
    else:run(*map(Path,sys.argv[1:]))
