"""Package a verified project, then render an offline gallery after native review."""
from pathlib import Path
import argparse,shutil,csv,json,base64
from PIL import Image,ImageChops,ImageStat
from contact import preview
from graded_album import read,picture,digest,checks,crop
from native_sheets import exports,inspect
from review_album import prepare

def matching_points(points,current,previous):
    """Project through the common Lightroom crop plane for equal rotations."""
    if current['CropAngle'] != previous['CropAngle']:
        raise ValueError('Different crop rotations')
    def axis(t,a,b):
        start,end='Crop'+a,'Crop'+b
        if not all(0<=r[start]<r[end]<=1 for r in (current,previous)):
            raise ValueError('Invalid crop bounds')
        return (current[start]+t*(current[end]-current[start])-previous[start])/(previous[end]-previous[start])
    result=[(axis(x,'Left','Right'),axis(y,'Top','Bottom')) for x,y in points]
    if not all(0<x<1 and 0<y<1 for x,y in result):
        raise ValueError('Detail outside earlier crop')
    return result

def build(folder,release=False):
    inventory=read(folder/'sources.json')
    cut=read(folder/'cut.json')
    if cut['sources']!=digest((folder/'sources.json').read_bytes()):raise ValueError('Inventory changed')
    run=inventory['slug']+'-'+cut['revision']
    state=folder/'state'
    ledger=state/'release'/run
    if read(ledger/'cut.started')['input']['cut']!=cut:raise ValueError('Cut has changed')
    data=read(ledger/'delivery.json')['result']
    rows={r['key']:r for r in inventory['rows']}
    if [r['key'] for r in data]!=[f['key'] for f in cut['frames'] if f['decision']=='select']:
        raise ValueError('Wrong delivery order')
    output=folder/'editions'/run
    review=output/'review'
    if release:
        grades=checks(exports(output),read(review/'review.json'))
        if set(grades)!={r['copy'] for r in data}:raise ValueError('Review does not match delivery')
        earlier=read(folder/'earlier.json') if (folder/'earlier.json').exists() else {}
    files=[];items=[]
    for n,r in enumerate(data,1):
        row=rows[r['key']]
        if r['source']!=row['label']:raise ValueError('Wrong source')
        p=Path(r['path'])
        proof=state/'runs'/run/(r['source']+'.jpg')
        if digest(p.read_bytes())!=r['hash'] or digest(proof.read_bytes())!=r['proof']:raise ValueError('Render changed')
        target=output/'Selects'/f"{n:03} {r['source']}.jpg"
        target.parent.mkdir(parents=True,exist_ok=True)
        with Image.open(p) as im, Image.open(proof) as small:
            im.load()
            if im.mode!='RGB' or im.getexif().get_ifd(34853) or abs(im.width/im.height-small.width/small.height)>.008:
                raise ValueError('Check GPS, mode and proportions '+p.name)
            delta=ImageStat.Stat(ImageChops.difference(im.resize((128,128)),small.convert('RGB').resize((128,128))))
            if max(delta.mean)>4:raise ValueError('Proof mismatch '+p.name)
            if not target.exists():
                with p.open('rb') as src,target.open('xb') as dst:shutil.copyfileobj(src,dst)
            if digest(target.read_bytes())!=r['hash']:raise ValueError('Output changed')
            files.append([str(target.relative_to(output)),r['source'],r['copy'],im.width,im.height,r['hash']])
            if release:
                g=grades[r['copy']]
                if g['sha256']!=r['hash'] or g['source']!=r['source']:raise ValueError('Review changed')
                current=dict(row)
                with preview(Path(inventory['root']),current) as camera:
                    if current['preview_sha256']!=row['preview_sha256']:raise ValueError('Camera preview changed')
                    camera.thumbnail((960,960))
                    image=picture(small,'JPEG')
                    small.thumbnail((300,300))
                    items.append(dict(source=r['source'],copy=r['copy'],chapter=str(r['chapter']),grade=g['grade'],
                        reason=r['intent']+' '+g['reason'],image=image,thumb=picture(small,'JPEG'),
                        camera=picture(camera.convert('RGB'),'JPEG'),friends='friends' in r['tags'],
                        story='story' in r['tags'],candidate='candidate' in r['tags'],
                        details=[picture(crop(im,pt,320,220)) for pt in g['regions']]))
                    if r['key'] in earlier:
                        base=earlier[r['key']]
                        raw=Path(base['path']).read_bytes()
                        if digest(raw)!=base['hash']:raise ValueError('Earlier proof changed')
                        items[-1]['previous']='data:image/jpeg;base64,'+base64.b64encode(raw).decode()
                        if 'edition' in base:
                            old=Path(base['edition'])
                            prior=[x for x in exports(old) if x['Original stem']==r['source']]
                            if len(prior)!=1 or prior[0]['SHA256']!=base['sha256']:
                                raise ValueError('Earlier export mismatch')
                            def bounds(directory,copy_id):
                                record=read(directory/(r['source']+'-crop.json'))['result']['photos']
                                if len(record)!=1 or record[0]['id']!=int(copy_id):
                                    raise ValueError('Wrong crop identity')
                                return record[0]['settings']
                            points=matching_points(g['regions'],bounds(proof.parent,r['copy']),
                                                   bounds(Path(base['path']).parent,prior[0]['Lightroom ID']))
                            with inspect(prior[0],old) as original:
                                items[-1]['earlier']=[picture(crop(original,pt,320,220)) for pt in points]
    if not release:
        with (output/'Index.csv').open('x',encoding='utf-8-sig',newline='') as fp:
            w=csv.writer(fp)
            w.writerow(['File','Original stem','Lightroom ID','Width','Height','SHA256'])
            w.writerows(files)
        prepare(output,review,read(folder/'profile.json'))
    else:
        tpl=Path(__file__).with_name('graded.html').read_text(encoding='utf8')
        tpl=tpl.replace('/*PROJECT_GROUPS*/',"""groups.Story=data.filter(x=>x.story);
groups.Candidates=data.filter(x=>x.candidate);
for(const k in groups)if(k!=='All'&&groups[k].length===data.length)groups[k]=[];""")
        html=tpl.replace('/*DATA*/',json.dumps(items).replace('<',r'\u003c')).replace('/*TITLE*/',json.dumps(run.replace('-',' ').title()))
        with (output/'Album.html').open('x',encoding='utf8') as fp:fp.write(html)
    print(output,len(files),'verified')

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('folder',type=Path)
    p.add_argument('action',choices=['prepare','release'])
    args=p.parse_args()
    build(args.folder,args.action=='release')
