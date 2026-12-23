import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {statSync} from 'node:fs';
import {project,execute} from './project.mjs';
import {verifyCollection} from './engine.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
function sample(){
  const folder=mkdtempSync(join(tmpdir(),'album-')),catalog=join(folder,'demo.lrcat');
  const path=join(folder,'frame.ARW');
  writeFileSync(path,'sample');
  const preview_sha256=hash('sample'),key=hash('frame.ARW|'+preview_sha256);
  const row={path:'frame.ARW',key,label:'frame',size:6,offset:0,length:6,preview_sha256,mtime:String(statSync(path,{bigint:true}).mtimeMs)};
  const sources=JSON.stringify({version:1,slug:'demo',root:folder,catalog,rows:[row]});
  writeFileSync(join(folder,'sources.json'),sources);
  const frame={key,label:'frame',chapter:1,decision:'select',intent:'Open shade',tags:['story'],edit:{set:{Exposure2012:.1}}};
  writeFileSync(join(folder,'cut.json'),JSON.stringify({sources:hash(sources),revision:'01',frames:[frame]}));
  return {p:project(folder),path,catalog};
}
test('preflight is read only and pending selections block development',async()=>{
  const {p,catalog,path}=sample();
  const ctx={status:async()=>({catalog:{path:catalog}}),call:async(tool,args)=>{
    assert.equal(tool,'add_to_catalog');assert.equal(args.dry_run,true);
    return {dryRun:true,failed:[],existed:[]};
  }};
  const result=await execute(p,'check',ctx);
  assert.deepEqual(result.missing,['frame.ARW']);
  assert(!existsSync(p.local));
  p.frames[0].c.decision='pending';
  await assert.rejects(execute(p,'develop',ctx),/Finish decisions/);
  await assert.rejects(execute(p,'check',{...ctx,status:async()=>({catalog:{path:'wrong'}})}),/Wrong catalog/);
  writeFileSync(path,'changed');
  await assert.rejects(execute(p,'check',ctx),/Changed RAW/);
});
test('reject foreign identities and edited inventory',async()=>{
  const {p,catalog}=sample();
  p.frames[0].c.edit.id=1;
  await assert.rejects(execute(p,'develop',{status:async()=>({catalog:{path:catalog}})}),/source IDs/);
  const source=join(p.folder,'sources.json');
  writeFileSync(source,readFileSync(source,'utf8')+' ');
  assert.throws(()=>project(p.folder),/Wrong inventory/);
});
test('all collection pages must match, including the last one',async()=>{
  const ids=Array.from({length:468},(_,i)=>i+1);
  const call=async(_,a)=>({photos:ids.slice(a.offset,a.offset+a.limit).map(id=>({id})),total:ids.length});
  await verifyCollection(call,1,ids);
  await assert.rejects(verifyCollection(call,1,[...ids.slice(0,-1),999]));
});
test('import in place, proof only, export in a second step, replay without extra writes',async()=>{
  const {p,path,catalog}=sample();
  const master={id:1,uuid:'a',online:true,virtualCopy:false,fileSize:6,path};
  const target={...master,id:2,uuid:'b',virtualCopy:true,copyName:'demo 01 - frame'};
  let inCatalog=false;
  const counts={add:0,copy:0,export:0};
  const ctx={status:async()=>({catalog:{path:catalog}}),call:async(tool,a,file)=>{
    switch(tool){
      case 'add_to_catalog':{
        const entry={id:1,path};
        if(a.dry_run)return {dryRun:true,failed:[],existed:inCatalog?[entry]:[]};
        counts.add++;inCatalog=true;return {failed:[],added:[entry],existed:[]};
      }
      case 'get_photo_info':return {photos:[a.ids[0]===1?master:target]};
      case 'create_virtual_copy':counts.copy++;return {copies:[target]};
      case 'inspect_repairs':return {count:0};
      case 'list_masks':return {masks:[]};
      case 'set_crop':case 'reset_settings':case 'set_develop_settings':assert.deepEqual(a.ids,[2]);return {};
      case 'get_preview':writeFileSync(file,'proof');return {};
      case 'get_develop_settings':return {photos:[{settings:{tone:{Exposure2012:.1,LensProfileEnable:1,AutoLateralCA:1}}}]};
      case 'create_collection':assert.deepEqual(a.ids,[2]);return {collection:{id:10}};
      case 'list_photos':return {photos:[target]};
      case 'export_photos':{
        counts.export++;
        const jpg=join(p.folder,'test.jpg');writeFileSync(jpg,'export');
        return {exported:[{id:2,path:jpg}],failed:[]};
      }
      default:throw Error(tool);
    }
  }};
  await execute(p,'develop',ctx);
  assert.equal(counts.export,0);
  await execute(p,'export',ctx);
  await execute(p,'export',ctx);
  assert.deepEqual(counts,{add:1,copy:1,export:1});
  const psd=join(p.folder,'master.psd');
  const ps={...ctx,label:'frame',call:async(name,args)=>{
    if(name==='ps_status')return {connected:true,photoshop:{documents:[{path:psd,bitsPerChannel:'bitDepth16',colorProfileName:'ProPhoto RGB'}]}};
    if(name==='ps_open'){assert.equal(args.path,psd);return {}}
    if(name==='export_photos'){
      assert.equal(args.format,'psd');
      assert.equal(args.bit_depth,16);
      assert.equal(args.sharpen,'none');
      writeFileSync(psd,'untouched',{flag:'wx'});
      return {exported:[{id:2,path:psd}],failed:[]};
    }
    return ctx.call(name,args);
  }};
  await assert.rejects(execute(p,'photoshop',{...ps,label:'other'}),/selected frame/);
  await execute(p,'photoshop',ps);
  await execute(p,'photoshop',ps);
  writeFileSync(psd,'retouched');
  await assert.rejects(execute(p,'photoshop',ps),/already modified/);
  assert.equal(readFileSync(psd,'utf8'),'retouched');
  writeFileSync(join(p.folder,'test.jpg'),'other');
  await assert.rejects(execute(p,'export',ctx),/Export changed/);
});
test('inspect pending masters once and detect changed exports without editing them',async()=>{
  const {p,catalog,path}=sample();
  const jpg=join(p.folder,'inspect.jpg');
  const master={id:1,uuid:'a',online:true,virtualCopy:false,fileSize:6,path};
  let exports=0;
  const ctx={status:async()=>({catalog:{path:catalog}}),call:async(tool,a)=>{
    if(tool==='add_to_catalog'){
      assert.equal(a.dry_run,true);
      return {dryRun:true,failed:[],existed:[master]};
    }
    if(tool==='get_photo_info')return {photos:[master]};
    assert.equal(tool,'export_photos');
    assert.deepEqual(a.ids,[1]);
    assert.equal(a.quality,100);
    exports++;
    writeFileSync(jpg,'render');
    return {failed:[],exported:[{id:1,path:jpg}]};
  }};
  await assert.rejects(execute(p,'inspect',ctx),/pending shortlist/);
  Object.assign(p.frames[0].c,{decision:'pending',edit:null,tags:[]});
  await execute(p,'inspect',ctx);
  await execute(p,'inspect',ctx);
  writeFileSync(jpg,'changed');
  await assert.rejects(execute(p,'inspect',ctx),/strictly equal/);
  assert.equal(exports,1);
});
test('inspection refreshes stale masks only on a verified virtual copy',async()=>{
  for(const wrong of [false,true]){
    const {p,catalog,path}=sample();
    Object.assign(p.frames[0].c,{decision:'pending',edit:null,tags:[]});
    const master={id:1,uuid:'a',online:true,virtualCopy:false,fileSize:6,path};
    const copy={...master,id:2,uuid:'b',virtualCopy:!wrong};
    const jpg=join(p.folder,'retry.jpg');
    let updates=0;
    const ctx={status:async()=>({catalog:{path:catalog}}),call:async(tool,a)=>{
      switch(tool){
        case 'add_to_catalog':assert(a.dry_run);return {dryRun:true,failed:[],existed:[master]};
        case 'get_photo_info':return {photos:[a.ids[0]===1?master:copy]};
        case 'create_virtual_copy':copy.copyName=a.name;return {copies:[copy]};
        case 'update_ai_masks':assert.deepEqual(a.ids,[2]);updates++;return {};
        case 'export_photos':
          if(a.ids[0]===1)return {exported:[],failed:[{id:1,error:'Its AI masks are out of date'}]};
          assert.deepEqual(a.ids,[2]);
          writeFileSync(jpg,'retry');
          return {exported:[{id:2,path:jpg}],failed:[]};
        default:throw Error(tool);
      }
    }};
    if(wrong)await assert.rejects(execute(p,'inspect',ctx),/Wrong inspection copy/);
    else{
      await execute(p,'inspect',ctx);
      await execute(p,'inspect',ctx);
      const rec=JSON.parse(readFileSync(join(p.local,'inspection',p.run,'inspect-0.json'))).result[0];
      assert.equal(rec.id,1);
      assert.equal(rec.renderCopy.id,2);
    }
    assert.equal(updates,wrong?0:1);
  }
});
