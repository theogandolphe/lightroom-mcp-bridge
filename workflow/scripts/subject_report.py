"""Measure only model proposals, without using prior inspection points."""
from pathlib import Path
import json,sys
from detail import sample
from detail_report import build
from native_sheets import exports,inspect

def report(folder,source,dest,review=None):
    data=json.loads(source.read_bytes())
    records=[]
    proposals={}
    for row,x in zip(exports(folder),data,strict=True):
        if (x['copy']!=int(row['Lightroom ID']) or x['source']!=row['Original stem']
                or x['sha256']!=row['SHA256'] or x['copy'] in proposals):
            raise ValueError('Wrong subject proposals')
        proposals[x['copy']]=x['points']
        points=[[a,b] for label,a,b,score in x['points']]
        with inspect(row,folder) as im:
            if im.width<224 or im.height<160:raise ValueError('Export too small')
            samples=[sample(im,point) for point in points]
        records.append(dict(copy=x['copy'],source=x['source'],sha256=x['sha256'],regions=points,samples=samples))
    return build(folder,review,dest,records=records,proposals=proposals)

if __name__=='__main__':report(*map(Path,sys.argv[1:]))
