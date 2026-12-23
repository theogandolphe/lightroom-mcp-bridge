import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {createHash} from 'node:crypto';
import {journal,verifyCollection} from './engine.mjs';

export async function collections(project,folder,parent,{call,status}){
  const root=resolve(folder);
  const rows=JSON.parse(readFileSync(join(root,'Manifest.json'),'utf8'));
  const labels=new Set(project.frames.map(f=>f.c.label));
  assert(parent.trim()&&rows.length&&new Set(rows.map(r=>r.copy)).size===rows.length);
  for(const r of rows){
    const file=resolve(root,r.file);
    assert(file.startsWith(root+sep)&&labels.has(r.source)&&['Hero','Strong','Album'].includes(r.grade));
    assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'),r.sha256);
  }
  for(let start=0;start<rows.length;start+=20){
    const batch=rows.slice(start,start+20);
    const {photos}=await call('get_photo_info',{ids:batch.map(r=>r.copy)});
    for(const r of batch){
      const p=photos.find(p=>p.id===r.copy);
      assert(p?.online&&(p.fileName===r.source+'.ARW'||p.fileName.startsWith(r.source+' - ')),r.source+' mismatched or offline: '+p?.fileName);
    }
  }
  const step=journal(join(project.local,'albums',createHash('sha256').update(parent).digest('hex')));
  const groups={'01 Story':r=>r.story,'02 Heroes':r=>r.grade==='Hero','03 People':r=>r.friends,
    '04 Action':r=>r.jump,'05 All selects':()=>true};
  for(const [name,include] of Object.entries(groups)){
    const ids=rows.filter(include).map(r=>r.copy);
    if(!ids.length)continue;
    const args={parent,name,ids};
    await status();
    const {collection}=await step(name.slice(0,2),args,()=>call('create_collection',args));
    await verifyCollection(call,collection.id,ids);
    console.log(name,ids.length,collection.id);
  }
}
