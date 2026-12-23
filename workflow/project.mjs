import assert from 'node:assert/strict';
import {checkHealing} from './engine.mjs';
import {createHash} from 'node:crypto';
import {readFileSync,realpathSync,openSync,closeSync,readSync,statSync} from 'node:fs';
import {join,resolve,relative,isAbsolute} from 'node:path';
import {sequence,validate,journal,checkMasks,identity,verifyCollection} from './engine.mjs';

const sha=b=>createHash('sha256').update(b).digest('hex');
const read=p=>JSON.parse(readFileSync(p,'utf8'));
const chunks=(a,n)=>Array.from({length:Math.ceil(a.length/n)},(_,i)=>a.slice(i*n,i*n+n));
export function project(dir){
  const folder=resolve(dir),source=join(folder,'sources.json');
  const album=read(source),cut=read(join(folder,'cut.json'));
  assert.equal(cut.sources,sha(readFileSync(source)),'Wrong inventory');
  assert(album.version===1&&isAbsolute(album.root)&&isAbsolute(album.catalog));
  assert(typeof album.slug==='string'&&typeof cut.revision==='string'&&/^[a-z0-9-]{1,32}$/.test(album.slug)&&/^[a-z0-9-]{1,20}$/.test(cut.revision));
  const run=album.slug+'-'+cut.revision;
  const rows=new Map(album.rows.map(x=>[x.key,x]));
  assert(rows.size&&rows.size===album.rows.length&&cut.frames.length===rows.size);
  const unique=new Set(),paths=new Set();
  const frames=cut.frames.map(c=>{
    const row=rows.get(c.key);
    assert(row&&row.label===c.label&&/^[A-Za-z0-9_-]{1,48}$/.test(c.label)&&!unique.has(c.label.toLowerCase()),'Frame identity');
    unique.add(c.label.toLowerCase());
    assert(['pending','reserve','select'].includes(c.decision));
    assert(Array.isArray(c.tags)&&c.tags.every(t=>['story','candidate','friends','action'].includes(t)));
    assert(c.decision==='select'||!c.tags.length,'Only selects may enter collections');
    const path=resolve(album.root,row.path);
    assert(!paths.has(path.toLowerCase()),'Duplicate source path');
    paths.add(path.toLowerCase());
    return {row,c,path};
  });
  return {folder,album,cut,frames,run,local:join(folder,'state')};
}

export function confirmSource(root,{row,path}){
  const rel=relative(realpathSync(root),realpathSync(path));
  assert(rel&&!isAbsolute(rel)&&!rel.split(/[\\/]/).includes('..')&&/\.arw$/i.test(rel),'Outside shoot');
  const stat=statSync(path,{bigint:true});
  assert(stat.isFile()&&Number(stat.size)===row.size&&String(stat.mtimeMs)===row.mtime,'Changed RAW '+row.path);
  assert(Number.isSafeInteger(row.offset)&&row.offset>=0&&Number.isSafeInteger(row.length)&&row.length>0&&row.length<=64000000&&row.offset+row.length<=row.size);
  const b=Buffer.alloc(row.length),fd=openSync(path,'r');
  try{assert.equal(readSync(fd,b,0,b.length,row.offset),b.length)}finally{closeSync(fd)}
  assert.equal(sha(b),row.preview_sha256,'Preview changed');
  assert.equal(sha(row.path+'|'+sha(b)),row.key);
}

function creative(c){
  assert(c.intent?.trim()&&c.edit?.set&&String(c.chapter??'').trim(),'Missing intent, chapter or settings for '+c.label);
  assert(Object.keys(c.edit).every(k=>['set','crop','masks','denoise','spots','cleanRetouch'].includes(k)),'Do not copy source IDs or paths into a grade');
  return {...c.edit,key:c.label,intent:c.intent,resetCrop:true};
}

export async function execute(p,mode,{call,status,label}){
  assert(['check','develop','export','photoshop','inspect'].includes(mode));
  const {album,frames,run,local,cut}=p;
  const guard=async()=>{
    const state=await status();
    assert.equal(resolve(state.catalog.path),resolve(album.catalog),'Wrong catalog');
    return state;
  };
  await guard();
  const inspection=mode==='inspect';
  const selected=frames.filter(f=>f.c.decision===(inspection?'pending':'select'));
  const pending=frames.filter(f=>f.c.decision==='pending').length;
  if(inspection)assert(pending===frames.length&&pending>0&&pending<=500,'Use a separate pending shortlist');
  else if(mode!=='check')assert(!pending&&selected.length&&selected.length<=500,'Finish decisions and select 1–500 frames');
  const title=album.slug+' '+cut.revision;
  const makePlan=masters=>({run,title,frames:selected.map(({c,path},i)=>({...creative(c),path,id:masters[i].id,uuid:masters[i].uuid}))});
  if(!inspection&&selected.length)validate(makePlan(selected.map((f,i)=>({id:i+1,uuid:'checking'}))));
  const targets=mode==='check'?frames:selected;
  for(const f of targets)confirmSource(album.root,f);
  const ledger=join(local,inspection?'inspection':'release',run);
  const step=mode==='check'?null:journal(ledger);
  if(step)await step('cut',{cut,catalog:album.catalog},async()=>true);
  const found=new Map();
  for(const batch of chunks(targets,50)){
    const files=batch.map(f=>({path:f.path}));
    await guard();
    const result=await call('add_to_catalog',{files,dry_run:true});
    assert(result.dryRun&&result.failed.length===0,'Catalog preflight failed '+JSON.stringify(result.failed));
    for(const x of result.existed)found.set(resolve(x.path),x.id);
  }
  const missing=targets.filter(f=>!found.has(f.path));
  const summary={sources:targets.length,pending,selected:selected.length,existing:found.size,missing:missing.map(f=>f.row.path)};
  if(mode==='check'){
    console.log(JSON.stringify({...summary,missing:missing.length,examples:summary.missing.slice(0,3)}));
    return summary;
  }
  if(mode!=='develop'&&!inspection)assert.equal(missing.length,0,'Source no longer catalogued');
  // Journal imports by stable source key. Recheck all catalog identities before editing.
  for(const batch of chunks(missing,50)){
    const files=batch.map(f=>({path:f.path}));
    const added=await step('add-'+sha(JSON.stringify(files)),files,async()=>{
      await guard();
      return call('add_to_catalog',{files});
    });
    assert.deepEqual(added.failed,[]);
    for(const x of [...added.added,...added.existed])found.set(resolve(x.path),x.id);
  }
  const masters=[];
  for(const batch of chunks(selected,20)){
    const ids=batch.map(f=>found.get(f.path));
    assert(ids.every(Number.isSafeInteger));
    const {photos}=await call('get_photo_info',{ids});
    for(const f of batch){
      const m=photos.find(x=>x.id===found.get(f.path));
      assert(m?.online&&!m.virtualCopy&&m.uuid&&resolve(m.path)===f.path&&m.fileSize===f.row.size,'Wrong master '+f.path);
      masters.push(m);
    }
  }
  assert.equal(new Set(masters.map(m=>m.uuid)).size,selected.length);
  if(inspection){
    const records=selected.map(({row},i)=>({key:row.key,label:row.label,id:masters[i].id,uuid:masters[i].uuid}));
    for(const [i,batch] of chunks(records,8).entries()){
      const args={ids:batch.map(r=>r.id),parent:ledger,folder:'Full-'+i,format:'jpeg',quality:100,metadata:'copyright',color_space:'sRGB'};
      const result=await step('inspect-'+i,{batch,args},async()=>{
        let r;
        do{await guard();r=await call('export_photos',args)}while(r.running);
        const output=[];
        assert.equal(r.exported.length+r.failed.length,batch.length);
        for(const item of batch){
          let out=r.exported.find(x=>x.id===item.id);
          let renderCopy;
          if(!out){
            const fail=r.failed.find(x=>x.id===item.id);
            assert(fail && /AI masks are out of date/i.test(fail.error),JSON.stringify(r.failed));
            const name=run+' inspection '+item.label;
            await guard();
            const created=await call('create_virtual_copy',{ids:[item.id],name});
            assert.equal(created.copies.length,1);
            const id=created.copies[0].id;
            const master=masters.find(m=>m.id===item.id);
            const verify=async()=>{
              await guard();
              const [photo]=(await call('get_photo_info',{ids:[id]})).photos;
              assert(photo.online && photo.virtualCopy && photo.id===id && id!==master.id &&
                photo.copyName===name && photo.uuid && photo.uuid!==master.uuid &&
                resolve(photo.path)===resolve(master.path) && photo.fileSize===master.fileSize,'Wrong inspection copy');
              return photo.uuid;
            };
            renderCopy={id,uuid:await verify()};
            await call('update_ai_masks',{ids:[id]});
            assert.equal(await verify(),renderCopy.uuid);
            let retry;
            const alternate={...args,ids:[id],folder:'Updated-'+id};
            do{await guard();retry=await call('export_photos',alternate)}while(retry.running);
            assert.deepEqual(retry.failed,[]);
            assert.equal(retry.exported.length,1);
            out=retry.exported[0];
            assert.equal(out.id,id);
          }
          output.push({...item,renderCopy,path:out.path,hash:sha(readFileSync(out.path))});
        }
        return output;
      });
      for(const x of result)assert.equal(sha(readFileSync(x.path)),x.hash);
      console.log('Checked master exports',i,result.length);
    }
    return;
  }
  const plan=makePlan(masters);
  const proofs=join(local,'runs',run);
  if(mode==='develop'){
    await sequence(plan,{call,status:guard,local,auditRepairs:true});
    console.log('Proofs ready. Inspect before export:',proofs);
    return;
  }
  const saved=read(join(proofs,'plan.started')).input;
  assert.deepEqual(saved.plan,plan,'Plan changed since rendering');
  assert.equal(saved.catalog,album.catalog);
  const delivery=[];
  for(const [i,f] of plan.frames.entries()){
    if(mode==='photoshop'&&f.key!==label)continue;
    const rec=read(join(proofs,f.key+'-verified.json'));
    const id=rec.copy.id;
    if(f.spots){
      const heal=read(join(proofs,f.key+'-heal.json')).result;
      if(checkHealing(heal,f.spots.length)){
        const review=read(join(proofs,f.key+'-heal-review.json'));
        assert(review.copy===id&&review.proof===rec.sha256&&review.accept===true&&review.reason?.trim(),
          'Inspect the flagged repair on this proof before export');
      }
    }
    identity((await call('get_photo_info',{ids:[id]})).photos[0],f,rec.copy);
    assert.equal(sha(readFileSync(join(proofs,f.key+'.jpg'))),rec.sha256);
    assert.deepEqual((await call('get_develop_settings',{ids:[id]})).photos[0].settings,rec.photo.settings);
    checkMasks(await call('list_masks',{id}),f.masks??[]);
    const {c}=selected[i];
    delivery.push({source:f.key,key:c.key,copy:id,tags:c.tags,chapter:c.chapter,intent:c.intent,proof:rec.sha256});
  }
  if(mode==='photoshop'){
    const frame=delivery[0];
    assert(frame,'Choose a selected frame');
    const item=read(join(ledger,'delivery.json')).result.find(x=>x.key===frame.key);
    assert(item?.copy===frame.copy&&item.proof===frame.proof&&sha(readFileSync(item.path))===item.hash,'Check delivered proof');
    const ps=await call('ps_status');
    assert(ps.connected&&!ps.photoshop.modal,'Check Photoshop bridge or open dialogs');
    const args={ids:[frame.copy],folder:run.slice(0,35)+' - '+label.slice(0,24)+' - '+frame.key.slice(0,12),
      format:'psd',bit_depth:16,metadata:'copyright',color_space:'ProPhotoRGB',sharpen:'none'};
    const master=await step('photoshop-'+label,args,async()=>{
      let result;
      do{await guard();result=await call('export_photos',args)}while(result.running);
      assert.deepEqual(result.failed,[]);
      const [out]=result.exported;
      assert(result.exported.length===1&&out.id===frame.copy&&/\.psd$/i.test(out.path));
      return {path:out.path,hash:sha(readFileSync(out.path))};
    });
    assert.equal(sha(readFileSync(master.path)),master.hash,'PSD already modified. Resume in Photoshop.');
    await call('ps_open',{path:master.path});
    const doc=(await call('ps_status')).photoshop.documents.find(d=>d.path&&resolve(d.path)===resolve(master.path));
    assert(doc?.bitsPerChannel==='bitDepth16'&&doc.colorProfileName==='ProPhoto RGB','Check Photoshop depth and profile');
    console.log(JSON.stringify({path:master.path,width:doc.width,height:doc.height,id:doc.id}));
    return doc;
  }
  for(const [label,tag] of [['Selects',null],['Story','story'],['Candidates','candidate'],['Friends','friends'],['Action','action']]){
    const ids=delivery.filter(x=>!tag||x.tags.includes(tag)).map(x=>x.copy);
    if(!ids.length)continue;
    await guard();
    const {collection}=await step(label,ids,()=>call('create_collection',{parent:title+' Album',name:label,ids}));
    await verifyCollection(call,collection.id,ids);
  }
  for(const [i,batch] of chunks(delivery,50).entries()){
    const args={ids:batch.map(x=>x.copy),parent:ledger,folder:'JPEG-'+i,format:'jpeg',quality:95,metadata:'copyright',color_space:'sRGB',sharpen:'screen'};
    const report=await step('export-'+i,args,async()=>{
      let r;
      do{await guard();r=await call('export_photos',args)}while(r.running);
      assert.deepEqual(r.failed,[]);
      assert.deepEqual(new Set(r.exported.map(x=>x.id)),new Set(args.ids));
      return r.exported.map(x=>({id:x.id,path:x.path,hash:sha(readFileSync(x.path))}));
    });
    for(const r of batch){
      const e=report.find(x=>x.id===r.copy);
      assert.equal(sha(readFileSync(e.path)),e.hash,'Export changed');
      Object.assign(r,{path:e.path,hash:e.hash});
    }
  }
  await step('delivery',delivery,async()=>delivery);
  console.log('Ready for native review',ledger);
}
