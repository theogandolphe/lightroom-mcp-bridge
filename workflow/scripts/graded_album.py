"""Publish a reviewed Selects index without changing any previous edition."""
from native_sheets import exports,inspect,crop
from pathlib import Path
import csv,json,hashlib,io,base64,shutil,sys
from PIL import Image,ImageChops,ImageStat

def read(p):return json.loads(Path(p).read_text(encoding='utf8'))
def digest(b):return hashlib.sha256(b).hexdigest()
def picture(im,fmt='PNG'):
    buf=io.BytesIO()
    im.save(buf,fmt,quality=90,compress_level=1)
    return 'data:image/'+fmt.lower()+';base64,'+base64.b64encode(buf.getvalue()).decode()
def checks(rows,reviews):
    byid={x['copy']:x for x in reviews}
    if len(byid)!=len(reviews) or len(rows)!=len(reviews):raise ValueError('Review coverage')
    ids=set()
    for r in rows:
        i=int(r['Lightroom ID'])
        x=byid.get(i)
        if not x or i in ids or x['source']!=r['Original stem'] or x['sha256']!=r['SHA256']:raise ValueError('Review identity')
        ids.add(i)
        if x['grade'] not in ('Strong','Album','Reserve') or not x['reason'].strip():raise ValueError('Review decision')
        if (x['grade']=='Strong')!= (x['limits']=='') or set(x['limits'])-set('FNDHA'):raise ValueError('Review limits')
        if len(set(map(tuple,x['regions'])))<3 or not all(len(p)==2 and all(0<q<1 for q in p) for p in x['regions']):raise ValueError('Review regions')
    return byid

def build(config):
    cfg=read(config)
    root=Path(config).parent
    old=root/cfg['input']
    dest=root/cfg['output']
    if dest.resolve()==old.resolve():raise ValueError('Use a new edition')
    rows=exports(old)
    prior=(root/cfg['gallery']).read_text(encoding='utf8')
    gallery=json.loads(prior.split('const data=',1)[1].split(';\nconst get=',1)[0])
    sources={x['source']:x for x in gallery}
    if len(sources)!=len(rows) or len(set(r['Original stem'] for r in rows))!=len(rows):raise ValueError('Ambiguous input')
    changed={}
    if cfg.get('changes'):
        for e in read(cfg['changes'])['result']['exported']:
            p=Path(e['path'])
            key=p.name.split(' ')[0]
            if key not in sources or key in changed:raise ValueError(key)
            with Image.open(p) as im:
                changed[key]={'Original stem':key,'Lightroom ID':e['id'],'SHA256':digest(p.read_bytes()),'Width':im.width,'Height':im.height,'File':p.name,'parent':p.parent}
    reviews=checks(rows+list(changed.values()),read(root/cfg['reviews']))
    manifest=[]
    display=[]
    for j,r in enumerate(rows,1):
        key=r['Original stem']
        before=sources[key]
        if int(r['Lightroom ID'])!=before['copy']:raise ValueError(key)
        current=changed.get(key,r)
        x=reviews[int(current['Lightroom ID'])]
        info=dict(source=key,chapter=before['chapter'],copy=x['copy'],grade=x['grade'],reason=x['reason'],limits=x['limits'],
                  friends=before.get('friends',False),story=before.get('story',False),revised=key in changed,sha256=x['sha256'])
        parent=current.get('parent',old)
        path=parent/current['File']
        media=dict(camera=before['camera'],image=before['image'],thumb=before['thumb'])
        if key in changed:
            with inspect(r,old) as im:
                media.update(previous=before['image'],earlier=[picture(crop(im,p,320,220)) for p in x['regions']])
            proof=Path(cfg['proofs'])/(key+'.jpg')
            rec=read(proof.with_name(key+'-verified.json'))
            if rec['copy']['id']!=x['copy'] or rec['sha256']!=digest(proof.read_bytes()):raise ValueError(key)
            media['image']='data:image/jpeg;base64,'+base64.b64encode(proof.read_bytes()).decode()
            with Image.open(proof) as small:
                small.thumbnail((320,320))
                media['thumb']=picture(small,'JPEG')
        with inspect(current,parent) as im, Image.open(io.BytesIO(base64.b64decode(media['image'].split(',')[1]))) as ref:
            if im.getexif().get_ifd(34853) or abs(im.width/im.height-ref.width/ref.height)>.008:raise ValueError('File metadata or shape '+key)
            delta=ImageStat.Stat(ImageChops.difference(im.resize((100,100)),ref.convert('RGB').resize((100,100)))).mean
            if max(delta)>4:raise ValueError((key,delta))
            media['details']=[picture(crop(im,p,320,220)) for p in x['regions']]
        rel=Path('Selects')/x['grade']/f'{j:03} {key}.jpg'
        out=dest/rel
        out.parent.mkdir(parents=True,exist_ok=True)
        if not out.exists():
            with path.open('rb') as inp,out.open('xb') as fp:shutil.copyfileobj(inp,fp)
        if digest(out.read_bytes())!=x['sha256']:raise ValueError('Changed delivery '+key)
        info.update(file=str(rel),width=int(current['Width']),height=int(current['Height']))
        manifest.append(info)
        display.append(dict(**info,**media))
    with (dest/'Index.csv').open('w',encoding='utf-8-sig',newline='') as f:
        w=csv.writer(f)
        w.writerow(['File','Original stem','Lightroom ID','Width','Height','SHA256','Use','Reason'])
        for x in manifest:w.writerow([x[k] for k in ('file','source','copy','width','height','sha256','grade','reason')])
    (root/(cfg['name']+'.json')).write_text(json.dumps(manifest,indent=2),encoding='utf8')
    tpl=Path(__file__).with_name('graded.html').read_text(encoding='utf8')
    html=tpl.replace('/*DATA*/',json.dumps(display).replace('<',r'\u003c')).replace('/*TITLE*/',json.dumps(cfg['title']).replace('<',r'\u003c'))
    (root/(cfg['name']+'.html')).write_text(html,encoding='utf8')
    changes=[x for x in display if x['revised']]
    if changes:
        quick=tpl.replace('/*DATA*/',json.dumps(changes).replace('<',r'\u003c')).replace('/*TITLE*/',json.dumps(cfg['title']+' / Revisions').replace('<',r'\u003c'))
        (root/(cfg['name']+'-revisions.html')).write_text(quick,encoding='utf8')
    print('Verified',len(manifest),'exports')
if __name__=='__main__':build(sys.argv[1])

