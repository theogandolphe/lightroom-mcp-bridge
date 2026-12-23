"""Create an isolated project for a subset of a scanned shoot by exact source keys."""
import argparse
from pathlib import Path
from intake import save
from graded_album import read,digest

def subset(source,dest,slug,frames,revision='01'):
    import re
    if not re.fullmatch('[a-z0-9-]{1,32}',slug) or not re.fullmatch('[a-z0-9-]{1,20}',revision):
        raise ValueError('Invalid slug or revision')
    inventory=read(source/'sources.json')
    if read(source/'cut.json')['sources']!=digest((source/'sources.json').read_bytes()):
        raise ValueError('Source inventory changed')
    bykey={r['key']:r for r in inventory['rows']}
    if not frames or len(set(f['key'] for f in frames))!=len(frames):
        raise ValueError('Supply distinct source keys')
    selected=[]
    for f in frames:
        r=bykey.get(f['key'])
        if not r or r['label']!=f['label']:raise ValueError('Wrong source for '+f['label'])
        selected.append(r)
    dest.mkdir(parents=True,exist_ok=False)
    save(dest/'sources.json',dict(inventory,slug=slug,rows=selected))
    save(dest/'profile.json',read(source/'profile.json'))
    save(dest/'cut.json',dict(sources=digest((dest/'sources.json').read_bytes()),revision=revision,frames=frames))
if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('source',type=Path)
    p.add_argument('dest',type=Path)
    p.add_argument('slug')
    p.add_argument('frames',type=Path)
    p.add_argument('--revision',default='01')
    a=p.parse_args()
    subset(a.source,a.dest,a.slug,read(a.frames),a.revision)
