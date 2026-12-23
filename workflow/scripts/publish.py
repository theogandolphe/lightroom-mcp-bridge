"""Publish a new, self-contained album from the current reviewed Lightroom exports."""
from pathlib import Path
import argparse, csv, json, tempfile
from graded_album import read, checks, picture, digest
from native_sheets import inspect
from trials import edition


def sequence(frames, grades, heroes, marks):
    available = {}
    for frame, grade in zip(frames, grades, strict=True):
        key = frame['key']
        if key in available or frame['label'] != grade['source']:
            raise ValueError('Invalid sequence')
        available[key] = grade
    for key, sha in heroes.items():
        grade = available.get(key)
        if not grade or grade['grade']!='Strong' or grade['sha256']!=sha or marks.get(key)=='Hold':
            raise ValueError('Hero needs the same reviewed Strong export')
    result = []
    for f in frames:
        key = f['key']
        grade = available[key]
        if grade['grade']=='Reserve' or marks.get(key)=='Hold':
            continue
        tags=f['tags']
        result.append(dict(key=key,source=f['label'],copy=grade['copy'],sha256=grade['sha256'],
                    grade='Hero' if key in heroes else grade['grade'],chapter=str(f['chapter']),
                    story='story' in tags or key in heroes,friends='friends' in tags,jump='action' in tags))
    if not result:raise ValueError('No reviewed photographs available for delivery')
    return sorted(result,key=lambda x:not x['story'])


def publish(folder):
    root, frames, rows = edition(folder)
    reviews = checks(rows,read(root/'review/review.json'))
    byid = {int(r['Lightroom ID']):r for r in rows}
    def optional(path):return read(path) if path.exists() else {}
    marks = optional(folder/('marks-'+root.name+'.json'))
    heroes = optional(root/'review/heroes.json')
    records = sequence(frames,[reviews[int(r['Lightroom ID'])] for r in rows],heroes,marks)
    title = root.name.replace('-',' ').title()
    chapters = list(dict.fromkeys(x['chapter'] for x in records))
    target = root/'Delivery'
    if target.exists():raise FileExistsError('Delivery exists. Use another revision.')
    with tempfile.TemporaryDirectory(dir=root) as staging:
        draft = Path(staging)/'Delivery'
        media = []
        for i,x in enumerate(records,1):
            r=byid[x['copy']]
            part='01 Story' if x['story'] else '02 More selects'
            src=(root/r['File']).resolve()
            if not src.stem.endswith(x['source']) or not all(c.isascii() and (c.isalnum() or c in '-_') for c in x['source']):
                raise ValueError('Invalid photo label')
            dest=draft/part/f"{i:03} {x['source']}.jpg"
            with inspect(r,root) as im:
                if im.getexif().get_ifd(34853):raise ValueError('GPS in export')
                x.update(file=dest.relative_to(draft).as_posix(),width=im.width,height=im.height)
                im.thumbnail((360,360))
                media.append(dict(x,chapter=chapters.index(x['chapter']),version=title,thumb=picture(im),
                                  reason='Reviewed photograph' if x['grade']!='Hero' else 'Portfolio selection'))
            dest.parent.mkdir(parents=True,exist_ok=True)
            with dest.open('xb') as fp:fp.write(src.read_bytes())
            if digest(dest.read_bytes())!=x['sha256']:raise ValueError('Changed export')
        with (draft/'Index.csv').open('x',encoding='utf-8-sig',newline='') as fp:
            writer=csv.DictWriter(fp,fieldnames=[k for k in records[0] if k!='key'],extrasaction='ignore')
            writer.writeheader()
            writer.writerows(records)
        payload=json.dumps(dict(title=title,chapters=[[title,c] for c in chapters],photos=media)).replace('<',r'\u003c')
        template=Path(__file__).with_name('album.html').read_text(encoding='utf8')
        (draft/'Album.html').write_text(template.replace('/*DATA*/',payload),encoding='utf8')
        draft.rename(target)
    print(len(records),'delivered to',target)
    return target

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('folder',type=Path)
    publish(parser.parse_args().folder)
