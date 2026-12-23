"""Compare inspection prompts to prior editorial focus labels. No image grading."""
import json,sys
from pathlib import Path

def audit(items):
    rows=[x for x in items if x['prior'] and x['prior']['grade']!='Pending']
    result={}
    for name,subset in [('All',rows),('Focus limit',[x for x in rows if 'F' in x['prior']['limits']]),
                        ('Strong',[x for x in rows if x['prior']['grade']=='Strong'])]:
        old=set()
        new=set()
        native=set()
        for x in subset:
            r=x['prior']
            if 'Focus' in r['signals']:native.add(x['label'])
            if {'Focus','Motion risk'}.intersection(x['warnings']):old.add(x['label'])
            if r['focus']['flags']:new.add(x['label'])
        old.update(native)
        result[name]=dict(total=len(subset),previous=len(old),nativePairPass=len(new),
                          nativeCombined=len(native|new),combined=len(old|new),
                          added=sorted(new-old),unflagged=sorted({x['label'] for x in subset}-old-new))
    return result

if __name__=='__main__':
    print(json.dumps(audit(json.loads(Path(sys.argv[1]).read_bytes())),indent=2))
