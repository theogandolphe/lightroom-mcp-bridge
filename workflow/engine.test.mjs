import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {validate,identity,checkSettings,checkMasks,journal,sequence} from './engine.mjs';

const frame={key:'A',id:1,path:'file.arw',uuid:'source',intent:'Sunset',set:{Exposure2012:1}};
const plan={run:'sun',title:'Sunset',frames:[frame]};
const master={...frame,online:true};
const copy={...master,id:2,uuid:'copy',copyName:'Sunset - A',virtualCopy:true};
const temp=()=>mkdtempSync(join(tmpdir(),'studio-'));
test('check crop limits before creating a virtual copy',()=>{
  const withScale=scale=>({...plan,frames:[{...frame,crop:{scale}}]});
  for(const s of [.298,1.01,null,NaN,'0.3'])assert.throws(()=>validate(withScale(s)),/Crop scale/);
  for(const s of [.3,1,undefined])validate(withScale(s));
});
test('reject ambiguous or unsafe plans',()=>{
  for(const p of [{...plan,run:'../x'},{...plan,frames:[frame,frame]},{...plan,frames:[{...frame,intent:''}]}])
    assert.throws(()=>validate(p));
});
test('RAW Denoise requires an explicit amount and manual luminance reduction off',()=>{
  const make=(denoise,LuminanceSmoothing)=>({...plan,frames:[{...frame,denoise,set:{LuminanceSmoothing}}]});
  for(const amount of [0,101,0.5,null,'43'])assert.throws(()=>validate(make(amount,0)));
  assert.throws(()=>validate(make(43,32)));
  validate(make(43,0));
});
test('master and virtual copy must be distinct and online',()=>{
  const expected={id:2,uuid:'copy',name:copy.copyName};
  identity(copy,frame,expected);
  for(const p of [master,{...copy,online:false},{...copy,path:'other.arw'},{...copy,uuid:'old'}])
    assert.throws(()=>identity(p,frame,expected));
});
test('reject clamped slider and stale AI mask',()=>{
  assert.throws(()=>checkSettings({settings:{tone:{Contrast2012:100}}},{Contrast2012:110}));
  assert.throws(()=>checkMasks({needsAIUpdate:true,masks:[]},[]));
});
test('a disconnected write cannot be replayed blindly',async()=>{
  const step=journal(temp());
  await assert.rejects(step('x',{},async()=>{throw Error('lost response')}));
  await assert.rejects(step('x',{},async()=>true),/Interrupted/);
});
test('resume completed sequence without repeating Lightroom writes',async()=>{
  let writes=0,drift=false;
  const ctx={local:temp(),status:async()=>({catalog:{path:'test'}}),call:async(tool,p,file)=>{
    switch(tool){
    case 'get_photo_info':return {photos:[p.ids[0]===1?master:copy]};
    case 'create_virtual_copy':writes++;return {copies:[copy]};
    case 'list_masks':return {masks:[]};
    case 'get_develop_settings':return {photos:[{settings:{basic:{LensProfileEnable:1,AutoLateralCA:1,Exposure2012:drift?0:1}}}]};
    case 'get_preview':writeFileSync(file,'test');return {};
    case 'create_collection':writes++;return {collection:{id:42}};
    case 'list_photos':return {photos:[copy]};
    case 'reset_settings':case 'set_develop_settings':assert.deepEqual(p.ids,[2]);writes++;return {};
    default:throw Error(tool);
    }
  }};
  await sequence(plan,ctx);
  await sequence(plan,ctx);
  assert.equal(writes,4);
  drift=true;
  await assert.rejects(sequence(plan,ctx),/drifted/);
  await assert.rejects(sequence({...plan,title:'Changed'},ctx),/Plan changed/);
});
test('overlap keeps proof order and stops before collection on a render failure',async()=>{
  for(const fail of [false,true]){
    const frames=[frame,{...frame,id:3,key:'B',uuid:'B',path:'second.arw',cleanRetouch:true}];
    const photos=new Map(),reset=[],renders=[];
    let rendering=false,created=false;
    for(const f of frames){
      photos.set(f.id,{...f,online:true});
      photos.set(f.id+1,{...f,id:f.id+1,online:true,virtualCopy:true,uuid:f.key+'-copy',copyName:'Sunset - '+f.key});
    }
    const job=sequence({...plan,frames},{local:temp(),overlap:true,status:async()=>({catalog:{path:'test'}}),call:async(tool,p,file)=>{
      switch(tool){
        case 'get_photo_info':return {photos:p.ids.map(id=>photos.get(id))};
        case 'create_virtual_copy':return {copies:[photos.get(p.ids[0]+1)]};
        case 'list_masks':return {masks:[]};
        case 'get_develop_settings':return {photos:[{settings:{basic:{LensProfileEnable:1,AutoLateralCA:1,Exposure2012:1}}}]};
        case 'get_preview':
          assert(!rendering);
          rendering=true;
          await new Promise(done=>setTimeout(done,12));
          if(fail)throw Error('render failed');
          renders.push(p.id);writeFileSync(file,String(p.id));rendering=false;return {};
        case 'clear_inherited_repairs':reset.push(p.id);return {after:0};
        case 'reset_settings':return {};
        case 'set_develop_settings':assert(photos.get(p.ids[0]).virtualCopy);return {};
        case 'create_collection':created=true;assert.deepEqual(p.ids,[2,4]);return {collection:{id:42}};
        case 'list_photos':return {photos:[photos.get(4),photos.get(2)]};
        default:throw Error(tool);
      }
    }});
    if(fail)await assert.rejects(job,/render failed/);
    else {await job;assert.deepEqual(renders,[2,4]);assert.deepEqual(reset,[4])}
    assert.equal(created,!fail);
  }
});

test('only faint changes can enter manual repair review', async()=>{
  const {checkHealing}=await import('./engine.mjs');
  const report={stored:1,verify:{spots:[{flagged:true,verdict:'nothing'}],flagged:[1],unexplained:[]}};
  assert.equal(checkHealing(report,1),true);
  assert.throws(()=>checkHealing(report,2));
  report.verify.unexplained.push({});
  assert.throws(()=>checkHealing(report,1));
  report.verify.unexplained=[];
  report.verify.spots[0].verdict='misplaced';
  assert.throws(()=>checkHealing(report,1));
  report.verify.spots=[{flagged:false}];
  report.verify.flagged=[];
  assert.equal(checkHealing(report,1),false);
});
test('retry inherited denoise strength once on the verified copy only',async()=>{
  const job={...plan,frames:[{...frame,denoise:46,set:{LuminanceSmoothing:0}}]};
  for(const [id,amount,expected] of [[2,46,2],[2,30,2],[1,46,1]]){
    let calls=0;
    const ctx={local:temp(),status:async()=>({catalog:{path:'test'}}),call:async(tool,p,file)=>{
      switch(tool){
      case 'get_photo_info':return {photos:[p.ids[0]===1?master:copy]};
      case 'create_virtual_copy':return {copies:[copy]};
      case 'list_masks':return {masks:[]};
      case 'reset_settings':case 'set_develop_settings':return {};
      case 'denoise':
        assert.deepEqual(p,{id:2,amount:46});
        return {id,enhance:{denoise:true,amount:++calls===1?30:amount}};
      case 'get_develop_settings':return {photos:[{settings:{basic:{LensProfileEnable:1,AutoLateralCA:1,LuminanceSmoothing:0}}}]};
      case 'get_preview':writeFileSync(file,'test');return {};
      case 'create_collection':return {collection:{id:42}};
      case 'list_photos':return {photos:[copy]};
      default:throw Error(tool);
      }
    }};
    for(let pass=0;pass<2;pass++){
      if(id===2&&amount===46)await sequence(job,ctx);
      else await assert.rejects(sequence(job,ctx),/Denoise not confirmed/);
      assert.equal(calls,expected);
    }
  }
});

test('check subject and luminance intersection before and after rendering',()=>{
  const mask={kind:'subject',name:'Shade',intersect:{kind:'luminance',range:{from:0,to:.35},smoothness:.24}};
  const input=m=>({...plan,frames:[{...frame,masks:[m]}]});
  validate(input(mask));
  assert.throws(()=>validate(input({...mask,intersect:{...mask.intersect,range:{from:.6,to:.3}}})));
  const component=(kind,op)=>({kind,op,active:true,inverted:false});
  const subject=component('subject','add');
  const verify=components=>checkMasks({masks:[{active:true,name:'Shade',components}]},[mask]);
  verify([subject,component('luminance','intersect')]);
  assert.throws(()=>verify([subject]));
  assert.throws(()=>verify([subject,component('luminance','add')]));
  assert.throws(()=>verify([subject,{...component('luminance','intersect'),active:false}]));
});
