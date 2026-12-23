"""Build blind contact sheets from Sony embedded previews. No Adobe catalog access."""
from pathlib import Path
import argparse, io, json
from hashlib import sha256
from PIL import Image, ImageDraw, ImageFont
import tifffile

def scan(root):
    rows = []
    for source in root.rglob('*'):
        if source.name.startswith('._') or source.suffix.lower() != '.arw':
            continue
        with tifffile.TiffFile(source) as raw:
            page = raw.pages[0]
            path = source.relative_to(root).as_posix()
            rows.append(dict(path=path, time=page.tags[306].value,
                orientation=int(page.tags[274].value), offset=page.dataoffsets[0],
                length=page.databytecounts[0], size=source.stat().st_size))
    if not rows:
        raise ValueError('No ARW files found')
    return sorted(rows, key=lambda r:(r['time'], r['path']))

def preview(root, row):
    with (root / row['path']).open('rb') as stream:
        stream.seek(row['offset'])
        data = stream.read(row['length'])
    row['preview_sha256'] = sha256(data).hexdigest()
    im = Image.open(io.BytesIO(data))
    im.draft('RGB', (370,370))
    turns = {1:0, 3:180, 6:270, 8:90}
    return im.rotate(turns[row['orientation']], expand=True)

def sheets(rows, root, out, cols=6, lines=5, width=350, height=255):
    font = ImageFont.truetype('arial.ttf', 16)
    batch = cols * lines
    for start in range(0,len(rows),batch):
        page = Image.new('RGB',(width*cols,height*lines),'#202020')
        draw = ImageDraw.Draw(page)
        for i,r in enumerate(rows[start:start+batch]):
            im = preview(root,r)
            im.thumbnail((width-6,height-26))
            x,y = (i%cols)*width, (i//cols)*height
            page.paste(im,(x+(width-im.width)//2,y+(height-24-im.height)//2))
            draw.text((x+8,y+height-23),f"{start+i+1:03}    {Path(r['path']).stem}    {r['time'][11:]}",font=font,fill='white')
        page.save(out / f'{1+start//batch:02}.jpg', quality=92)

def build(root,out):
    rows = scan(root)
    out.mkdir(parents=True,exist_ok=False)
    sheets(rows,root,out)
    for n,r in enumerate(rows,1):
        r['index'] = n
        r['key'] = sha256((r['path']+'|'+r['preview_sha256']).encode()).hexdigest()
    (out/'index.json').write_text(json.dumps(rows,indent=2),encoding='utf8')
    print(len(rows),'sources,',len(set(r['preview_sha256'] for r in rows)),'distinct previews')

if __name__=='__main__':
    cli=argparse.ArgumentParser()
    cli.add_argument('root',type=Path)
    cli.add_argument('out',type=Path)
    args=cli.parse_args()
    build(args.root,args.out)
