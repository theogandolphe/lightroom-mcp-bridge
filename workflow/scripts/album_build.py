"""Combine reviewed renditions into a new local edition without changing the input album."""
from pathlib import Path
import csv,json,re,tempfile
from PIL import Image
from graded_album import digest,read,picture,checks
from trials import edition
from finish_review import compare
from editorial import build as editorial_plan


def require(ok,message):
    if not ok:raise ValueError(message)


def replacement(change):
    label=change['label']
    if 'revision' in change:
        folder=Path(change['folder'])
        result=compare(folder,label,change['revision'])
        require(result['file'].startswith('file:'),'Expected local proof')
        run=read(folder/'sources.json')['slug']+'-'+read(folder/'cut.json')['revision']
        ledger=folder/'state/release'/run
        path=Path(read(ledger/('finish-'+change['revision']+'-'+label)/'proof.json')['result']['path'])
        require(result['sha256']==change['sha256'],'Different Photoshop proof')
        copy,reason,limits=result['copy'],change['reason'],change.get('limits','')
    elif 'folder' in change:
        folder=Path(change['folder'])
        root,frames,rows=edition(folder)
        frame,row=next((f,r) for f,r in zip(frames,rows,strict=True) if f['key']==change['key'])
        copy=int(row['Lightroom ID'])
        note=checks(rows,read(root/'review/review.json'))[copy]
        require(note['source']==label and note['sha256']==change['sha256'] and note['grade']==change['grade'],'Review mismatch')
        path=root/row['File']
        reason,limits=note['reason'],note['limits']
    else:
        path=Path(change['file'])
        copy,reason,limits=change['copy'],change['reason'],change.get('limits','')
    if 'folder' in change:
        cut=read(folder/'cut.json')
        require(any(f['label']==label and f['key']==change['key'] and f['decision']=='select' for f in cut['frames']),'Wrong project key')
        marks=folder/('marks-'+read(folder/'sources.json')['slug']+'-'+cut['revision']+'.json')
        require(not marks.exists() or read(marks).get(change['key'])!='Hold','Held alternative')
    require(change['grade'] in ('Hero','Strong','Album') and reason.strip() and
            (change['grade']=='Album' or not limits),'Invalid review')
    return dict(path=path,copy=copy,reason=reason,limits=limits,grade=change['grade'],
                version=change['version'],sha256=change['sha256'])


def validate(rows,blocked,chapters):
    for k in ('source','copy','sha256'):
        require(len({r[k] for r in rows})==len(rows)>0,'Missing or duplicate '+k)
    story=[x['story'] for x in rows if x['story']]
    require(story==list(range(1,len(story)+1)),'Story order changed')
    for r in rows:
        name=r['source']
        require(re.fullmatch('[A-Za-z0-9_-]+',name) and name not in blocked,'Held or invalid '+name)
        require(0<=r['chapter']<len(chapters) and r['grade'] in ('Strong','Hero','Album'),'Invalid grade or chapter')
        require(r['grade']!='Hero' or (r['story'] and not r['limits']),'Hero review required')


def assemble(spec):
    folder=Path(spec['project'])
    require(digest((folder/'sources.json').read_bytes())==spec['sources'],'Inventory changed')
    plan=editorial_plan(folder)
    keys={x['label']:x['key'] for x in plan['rows']}
    blocked=set(spec.get('blocked',[]))|{x['label'] for x in plan['rows'] if x['held']}
    base=Path(spec['base']).read_bytes()
    require(digest(base)==spec['baseHash'],'Earlier edition changed')
    rows=json.loads(base)
    validate(rows,blocked,spec['chapters'])
    index={r['source']:r for r in rows}
    for r in rows:
        require(r['source'] in keys,'Missing RAW reference')
        r['path']=Path(spec['directory'])/r['file']
    used=set()
    for c in spec['changes']:
        name=c['label']
        require(name not in used and keys.get(name)==c['key'] and name not in blocked,'Unexpected change '+name)
        used.add(name)
        old=index.get(name)
        require((old or {}).get('sha256')==c['previous'],'Wrong earlier render')
        if old is None:
            old=dict(source=name,chapter=c['chapter'],friends=c.get('friends',False),jump=c.get('jump',False),story=0)
            rows.append(old)
        elif old['grade']=='Hero':
            require(c['grade']=='Hero','Hero lost')
        old.update(replacement(c))
    rows.sort(key=lambda r:(not r['story'],r['story'],r['source']))
    validate(rows,blocked,spec['chapters'])
    selected={keys[x['source']] for x in rows}
    missing=[c['title'] for c in plan['coverage'] if not selected.intersection(c['keys'])]
    require(not any(c['confirmed'] and c['title'] in missing for c in plan['coverage']),'Missing confirmed coverage')
    print(len(rows),'selected from',len(keys),'sources. Unmatched detector groups',missing)
    return rows


def deliver(rows,chapters,target,title=None):
    target=target.resolve()
    manifest=target/'Manifest.json'
    records=[]
    tiles=[]
    if target.exists():require(manifest.is_file(),'Existing folder without delivery receipt')
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        draft=Path(tmp)
        for i,entry in enumerate(rows,1):
            row=entry.copy()
            path=row.pop('path')
            data=path.read_bytes()
            require(digest(data)==row['sha256'],'Changed source '+str(path))
            section='01 Story' if row['story'] else '02 More selects'
            row['file']=section+f"/{i:03} {row['source']}.jpg"
            out=(target if target.exists() else draft)/row['file']
            if not target.exists():
                out.parent.mkdir(exist_ok=True)
                out.write_bytes(data)
            require(digest(out.read_bytes())==row['sha256'],'Changed output '+str(out))
            with Image.open(out) as im:
                require(im.format=='JPEG' and im.mode=='RGB' and not im.getexif().get_ifd(34853),'JPEG or GPS check failed')
                im.load()
                row.update(width=im.width,height=im.height)
                im.thumbnail((360,360))
                tiles.append(dict(row,thumb=picture(im)))
            records.append(row)
        payload=json.dumps(dict(title=title,chapters=chapters,photos=tiles)).replace('<',r'\u003c')
        html=Path(__file__).with_name('album.html').read_text(encoding='utf8')
        (draft/'Album.html').write_text(html.replace('/*DATA*/',payload),encoding='utf8')
        (draft/'Manifest.json').write_text(json.dumps(records,indent=2),encoding='utf8')
        with (draft/'Index.csv').open('w',newline='',encoding='utf-8-sig') as fp:
            w=csv.DictWriter(fp,fieldnames=list(records[0]))
            w.writeheader()
            w.writerows(records)
        if target.exists():
            for f in draft.iterdir():require((target/f.name).read_bytes()==f.read_bytes(),'Changed delivery '+f.name)
            require({p.relative_to(target).as_posix() for p in target.rglob('*.jpg')}=={r['file'] for r in records},'Unexpected JPEG')
        else:draft.rename(target)
    print('Verified',len(rows),'JPEGs',target)
    return target/'Album.html'
