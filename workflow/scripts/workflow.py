"""Advance a Fieldroom project from its verified receipts. No unattended review grades."""
import argparse,json,subprocess,sys
from pathlib import Path
from desk import Shoot
from graded_album import read,digest,checks
from album_build import assemble,deliver,validate,replacement,require
from editorial import build as refresh,reviewed
from publish import sequence
from trials import edition

BASE=Path(__file__).resolve().parents[1]


def command(*args):
    subprocess.run([str(x) for x in args],cwd=BASE,check=True)


def report(folder,state,message,links):
    from html import escape
    links=[(text,path) for text,path in links if path.is_file()]
    page=folder/'Workflow.html'
    nav=''.join(f'<a href="{escape(p.resolve().as_uri())}">{escape(k)} ↗</a>' for k,p in links)
    html=f"""<!doctype html><meta charset="utf-8"><title>Fieldroom · Album workflow</title>
<style>body{{max-width:820px;margin:10vh auto;padding:24px;background:#11191a;color:#f6f3e9;font:18px/1.6 system-ui}}small,a{{color:#ecb77e}}h1{{font:42px Georgia}}a{{display:inline-block;border:1px solid #456064;padding:10px 14px;margin:6px;text-decoration:none;border-radius:6px}}</style>
<small>FIELDROOM &nbsp; / &nbsp; {escape(folder.name)}</small><h1>{escape(state)}</h1><p>{escape(message)}</p>{nav}"""
    tmp=page.with_suffix('.tmp')
    tmp.write_text(html,encoding='utf8')
    tmp.replace(page)
    print(state,message)
    return state


def decisions(plan):
    eligible=[r for r in plan['rows'] if not r['held'] and not r['mark'].startswith('Check')]
    picked={r['key'] for r in eligible if r['decision']=='select' or r['mark']=='Keep'}
    missing=[c['title'] for c in plan['coverage'] if c['confirmed'] and not picked.intersection(c['keys'])]
    return picked,missing


def package(p,plan):
    root,frames,entries=edition(p.folder)
    notes=checks(entries,read(root/'review/review.json'))
    hero=root/'review/heroes.json'
    heroes=read(hero) if hero.exists() else {}
    records=sequence(frames,[notes[int(r['Lightroom ID'])] for r in entries],heroes,p.marks)
    byid={int(r['Lightroom ID']):r for r in entries}
    choices=root/'review/choices.json'
    overrides=read(choices) if choices.exists() else {}
    keys={r['key'] for r in records}
    require(overrides.keys()<=keys,'Choice outside selected frames')
    require(all(keys.intersection(c['keys']) for c in plan['coverage'] if c['confirmed']),'Missing confirmed coverage')
    chapters=list(dict.fromkeys(x['chapter'] for x in records))
    position=0
    for row in records:
        e=byid[row['copy']]
        source=(root/e['File']).resolve()
        require(source.is_relative_to(root.resolve()) and digest(source.read_bytes())==row['sha256'],'Changed original export')
        note=notes[row['copy']]
        if row['story']:position+=1
        row.update(chapter=chapters.index(row['chapter']),story=position if row['story'] else 0,
                   version=root.name,reason=note['reason'],limits=note['limits'],path=source)
        if row['key'] in overrides:
            alt=overrides[row['key']]
            require(alt.get('folder') and alt['previous']==row['sha256'] and alt['key']==row['key'] and
                    alt['label']==row['source'] and row['grade']==alt['grade'],'Recheck finish or Hero approval')
            row.update(replacement(alt))
    validate(records,{r['label'] for r in plan['rows'] if r['held']},chapters)
    title=root.name.replace('-',' ').title()
    return deliver(records,[[title,c] for c in chapters],root/'Delivery',title)


def batch_path(p):
    stamp=digest(json.dumps([p.cut,p.marks],sort_keys=True).encode())[:10]
    return p.folder/'batches'/(p.album['slug'][:16]+'-cut-'+stamp)


def advance(folder,keeps=False):
    p=Shoot(folder)
    if folder.parent.name=='batches' and (folder/'study.json').is_file():
        parent=Shoot(folder.parent.parent)
        require(batch_path(parent).resolve()==folder.resolve(),'Selection changed. Reopen the parent shoot.')
        require(read(folder/'study.json')['cut']==digest((folder/'cut.json').read_bytes()),'Batch recipe changed')
    scout=folder/'scout'
    if not all((scout/name).exists() for name in ('review.json','moments.json')):
        command(sys.executable,'scripts/scout.py',folder)
    plan=refresh(folder)
    links=[('First look',scout/'Judgment.html'),('Editorial plan',scout/'Plan.html'),('Sequences',scout/'Moments.html'),('Shoot review',scout/'Review.html')]
    picked,missing=decisions(plan)
    if keeps and p.pending and picked and not missing:
        from auto_edit import first
        require(all(f['decision']!='select' for f in p.frames.values()),'Finish the partially edited cut first')
        dest=batch_path(p)
        labels=[f['label'] for f in p.frames.values() if f['key'] in picked]
        if not dest.exists():first(folder,dest,dest.name,labels)
        study=read(dest/'study.json')
        require(study['source']==str(folder.resolve()) and digest((dest/'cut.json').read_bytes())==study['cut'],'Draft changed')
        if study['skipped']:
            return report(folder,'Review marked frames',str(study['skipped'])+' Resolve the checks or change the marks before developing.',links)
        require(set(Shoot(dest).frames)==picked,'Draft selection changed')
        coverage={c['title']:[k for k in c['keys'] if k in picked] for c in plan['coverage'] if c['confirmed']}
        if coverage and not (dest/'coverage.json').exists():
            with (dest/'coverage.json').open('x',encoding='utf8') as f:json.dump(coverage,f)
        result=advance(dest)
        return report(folder,result,'Working selection in '+str(dest),[('Open batch',dest/'Workflow.html')]+links)
    if p.pending or not p.ready or missing:
        msg=f'{len(p.frames)} sources. {p.pending} pending. {len(picked)} selected or marked Keep. '
        if missing:msg+='Missing coverage: '+', '.join(missing)+'. '
        return report(folder,'Review the selection',msg+'Use Test two edits for marked frames or complete the cut before development.',links)
    selected={f['key'] for f in p.frames.values() if f['decision']=='select'}
    if not p.exports:
        require(selected<=picked,'Resolve Hold or Check on selected frames')
        if not p.proved:command('node','studio.mjs','project',folder,'develop')
        require(Shoot(folder).marks==p.marks,'Marks changed before export')
        command('node','studio.mjs','project',folder,'export')
        p=Shoot(folder)
    if not (p.edition/'Index.csv').exists():
        command(sys.executable,'scripts/project.py',folder,'prepare')
    root,frames,entries=edition(folder)
    notes=reviewed(entries,read(root/'review/review.json'))
    plan=refresh(folder)
    links.insert(0,('Review overview',root/'review/overview-001.jpg'))
    if len(notes)<len(entries):
        return report(folder,'Inspect native detail',f'{len(notes)} of {len(entries)} reviewed. Use Review export in Fieldroom. Strong frames can enter style and Photoshop trials.',links)
    if any(p.marks.get(k,'').startswith('Check') for k in selected):
        return report(folder,'Resolve check marks','Review flagged photographs before delivery.',links)
    delivery=root/'Delivery'
    if delivery.exists() and not (delivery/'Manifest.json').exists():
        require((delivery/'Album.html').is_file(),'Incomplete older delivery')
        return report(folder,'Previous delivery','Older delivery preserved. Start another revision to change it.',[('Open album',delivery/'Album.html')]+links)
    album=package(Shoot(folder),plan)
    return report(folder,'Delivery verified','The gallery is local. No images were uploaded.',[('Open album',album)]+links)


def main():
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('folder',type=Path)
    cli.add_argument('--from-raw',type=Path)
    cli.add_argument('--catalog',type=Path)
    cli.add_argument('--revision-plan',type=Path)
    cli.add_argument('--keeps',action='store_true')
    args=cli.parse_args()
    folder=args.folder.resolve()
    if args.revision_plan:
        spec=read(args.revision_plan)
        return deliver(assemble(spec),spec['chapters'],folder,spec.get('title'))
    if args.from_raw:
        from intake import intake
        if not args.catalog:cli.error('Supply --catalog')
        if not folder.exists():intake(args.from_raw,folder,folder.name,args.catalog)
        inv=read(folder/'sources.json')
        require(Path(inv['root']).resolve()==args.from_raw.resolve() and Path(inv['catalog']).resolve()==args.catalog.resolve(),'Different shoot')
    advance(folder,args.keeps)


if __name__=='__main__':main()
