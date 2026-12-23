"""Produce a review queue without changing a cut, Lightroom or source files."""
from collections import defaultdict
from pathlib import Path
import json, re, sys
from graded_album import checks, read, digest


def reviewed(rows, records):
    """Allow an incomplete review, but never borrow an earlier export's grade."""
    expected = {int(r['Lightroom ID']): r for r in rows}
    seen = set()
    complete = []
    for g in records:
        r = expected.get(g['copy'])
        if not r or g['copy'] in seen or (g['source'], g['sha256']) != (r['Original stem'], r['SHA256']):
            raise ValueError('Review identity')
        seen.add(g['copy'])
        if g['grade'] is not None:
            complete.append(g)
    return checks([expected[g['copy']] for g in complete],complete)


def plan(frames, evidence, moments, profile, marks, required, grades):
    cut = {f['key']: f for f in frames}
    bykey = {x['key']: x for x in evidence}
    if (len(cut)!=len(frames) or len(bykey)!=len(evidence) or cut.keys()!=bykey.keys()
            or not marks.keys()<=cut.keys() or not grades.keys()<=cut.keys()):
        raise ValueError('Review inventory mismatch')
    first = set()
    for m in moments:
        first.update(m['frames'][i]['key'] for i in m['inspect'])
    if not first<=cut.keys():
        raise ValueError('Unknown sequence member')
    groups = defaultdict(list)
    rows = []
    for x in evidence:
        key = x['key']
        f = cut[key]
        if x['label']!=f['label'] or f['decision'] not in ('pending','reserve','select'):
            raise ValueError('Wrong frame or decision')
        grade = grades.get(key,{}).get('grade')
        status = f['decision']
        tags = f.get('tags',[])
        warning = list(x['warnings'])
        mark = marks.get(key,'')
        role = x['genre']
        action = role in ('Action','Possible action') or 'action' in tags
        group = role=='Group'
        if group:groups[(x['session'],'Group')].append(key)
        if action:groups[(x['session'],'Action')].append(key)
        earlier=x.get('earlier') or x.get('prior') or {}
        held = status=='reserve' or grade=='Reserve' or mark=='Hold' or (
            not grade and (earlier.get('grade')=='Reserve' or (not x.get('earlier') and x['status']=='Reserve')))
        issues = []
        if held and (status=='select' or mark=='Keep'):
            issues.append('Resolve hold')
        if not held:
            if mark.startswith('Check'):issues.append(mark)
            if mark=='Keep' and status=='pending':issues.append('Marked keep')
            if not grade and ('Check detail'==x['status'] or set(warning)&{'Focus','Motion risk','Shadow noise risk','Grain'}):
                issues.append('Subject detail')
            if not grade and set(warning)&{'Perspective','Alignment'}:issues.append('Geometry')
            if status=='select' and not grade:issues.append('Awaiting native review')
            if 'candidate' in tags:
                issues.append('Compare finish' if grade=='Strong' else 'Candidate on hold')
        edit = f.get('edit') or {}
        modes = ['travel']
        if group or role in ('Portrait','Documentary') or 'friends' in tags:modes.append('people')
        if group:modes.append('group')
        if role=='Portrait':modes.append('portrait')
        if action:modes.extend(['action','identity'])
        if set(warning)&{'Bright background','Dark subject'}:modes.append('backlight')
        if edit.get('masks'):modes.append('mask')
        if 'candidate' in tags:modes.extend(['alternative','finish'])
        prompts = [s for m in modes for s in profile['checks'].get(m,[])]
        rows.append(dict(key=key,label=x['label'],session=x['session'],orientation=x['orientation'],genre=role,decision=status,
                         mark=mark,grade=grade,held=held,issues=issues,checks=prompts,warnings=warning,
                         idea=x['idea'],first=key in first,coverage=[],earlier=earlier.get('grade'),
                         reason=grades.get(key,earlier).get('reason','')))
    indexed = {r['key']:r for r in rows}
    coverage = []
    def track(title,keys,confirmed):
        if not isinstance(keys,list) or not title.strip() or len(set(keys))!=len(keys) or not set(keys)<=cut.keys():
            raise ValueError('Invalid coverage brief')
        pool = [indexed[k] for k in keys]
        picks = [r for r in pool if r['decision']=='select' and not r['held']]
        state = ('Reviewed' if any(r['grade'] in ('Album','Strong') for r in picks)
                 else 'Selected' if picks else 'Missing')
        coverage.append(dict(title=title,state=state,confirmed=confirmed,keys=keys))
        for r in pool:
            r['coverage'].append(title)
            if state=='Missing' and not r['held'] and 'Coverage' not in r['issues']:
                r['issues'].append('Coverage')
    for name,keys in required.items():track(name,keys,True)
    for (session,role),keys in groups.items():track(f'{role} · session {session}',keys,False)
    def priority(r):
        return (0 if 'Resolve hold' in r['issues'] else 5 if r['held'] else
                1 if 'Coverage' in r['issues'] else 2 if r['issues'] else
                3 if r['decision']=='pending' else 4,not r['first'])
    return dict(coverage=coverage,rows=sorted(rows,key=priority),direction=profile['direction'])


def build(folder):
    cut=read(folder/'cut.json')
    manifest=folder/'sources.json'
    if digest(manifest.read_bytes())!=cut['sources']:raise ValueError('Changed source inventory')
    album=read(manifest)
    run=album['slug']+'-'+cut['revision']
    if not re.fullmatch('[a-z0-9-]{1,53}',run):raise ValueError('Invalid run')
    dest=folder/'scout'
    def optional(path):return read(path) if path.exists() else {}
    profile=read(folder/'profile.json')
    evidence=read(dest/'review.json')
    if [(r['key'],r['label']) for r in album['rows']]!=[(x['key'],x['label']) for x in evidence]:
        raise ValueError('Scan this shoot again')
    # Optional and private: decisions from earlier shoots, and the numbers judgment.py learned from them.
    library=Path(__file__).resolve().parents[1]/'library'
    history=optional(library/'selection-history.json')
    for x in evidence:
        old=history.get(x['key'])
        if old and old['label']==x['label']:x['earlier']=old
    grades={}
    if (folder/'editions'/run/'Index.csv').exists():
        from trials import edition
        root,selected,rows=edition(folder)
        reviews=reviewed(rows,optional(root/'review/review.json'))
        for frame,row in zip(selected,rows,strict=True):
            path=(root/row['File']).resolve()
            if not path.is_relative_to(root.resolve()) or digest(path.read_bytes())!=row['SHA256']:
                raise ValueError('Changed export')
            grade=reviews.get(int(row['Lightroom ID']))
            if grade:grades[frame['key']]=grade
    result=plan(cut['frames'],evidence,read(dest/'moments.json'),profile,
                optional(folder/f'marks-{run}.json'),optional(folder/'coverage.json'),grades)
    result.update(run=run,sources=cut['sources'],profile=profile['version'])
    model=optional(library/'preview-model.json')
    if model:
        from judgment import publish
        publish(dest,evidence,album,result,model)
    template=Path(__file__).with_suffix('.html').read_text(encoding='utf8')
    if not model:template=template.replace('<a href="Judgment.html">First look ↗</a>','')
    payload=json.dumps(result,ensure_ascii=True).replace('<',r'\u003c')
    for name,body in [('plan.json',payload),('Plan.html',template.replace('/*PLAN*/',payload))]:
        path=dest/name
        tmp=path.with_suffix('.tmp'+path.suffix)
        tmp.write_text(body,encoding='utf8')
        tmp.replace(path)
    print(len(result['rows']),'frames,',sum(c['state']=='Missing' for c in result['coverage']),'coverage checks')
    return result

if __name__=='__main__':build(Path(sys.argv[1]))
