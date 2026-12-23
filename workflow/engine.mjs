import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';

const json=file=>JSON.parse(readFileSync(file,'utf8'));
const hash=data=>createHash('sha256').update(data).digest('hex');
const put=(file,value)=>writeFileSync(file,JSON.stringify(value,null,2),{flag:'wx'});
const digest=value=>hash(JSON.stringify(value));
const safe=s=>typeof s==='string' && /^[a-zA-Z0-9_-]+$/.test(s);

export function validate(plan){
  assert(safe(plan.run) && plan.title?.trim() && plan.frames?.length,'Missing run, collection or frames');
  const keys=new Set();
  for(const f of plan.frames){
    assert(safe(f.key) && !keys.has(f.key),'Missing or duplicate frame key');
    keys.add(f.key);
    assert(f.intent?.trim() && f.uuid && f.path && Number.isSafeInteger(f.id),'Incomplete source');
    assert(Object.keys(f.set??{}).length,'Provide develop settings');
    if(f.crop?.scale!==undefined)
      assert(Number.isFinite(f.crop.scale)&&f.crop.scale>=.3&&f.crop.scale<=1,'Crop scale must be between 0.3 and 1');
    if(f.denoise!==undefined){
      assert(Number.isInteger(f.denoise)&&f.denoise>=1&&f.denoise<=100,'Invalid Denoise amount');
      assert.equal(f.set.LuminanceSmoothing,0,'Do not stack manual and AI noise reduction');
    }
    assert(!f.masks?.some(m=>!m.name || !m.kind),'Name each mask');
    for(const m of f.masks??[])if(m.intersect!==undefined){
      const {from,to}=m.intersect?.range??{};
      assert(m.kind==='subject' && !m.invert && m.intersect?.kind==='luminance' &&
        Number.isFinite(from)&&Number.isFinite(to)&&from>=0&&to<=1&&from<to&&
        Number.isFinite(m.intersect.smoothness)&&m.intersect.smoothness>=0&&m.intersect.smoothness<=1,
        'Invalid subject luminance intersection');
    }
    assert.equal(new Set((f.masks??[]).map(m=>m.name)).size,f.masks?.length??0,'Duplicate mask');
  }
}
export function identity(p,f,copy){
  assert(p?.online && resolve(p.path)===resolve(f.path),'Wrong path or offline');
  if(copy){
    assert(p.virtualCopy && p.id!==f.id && p.id===copy.id && p.uuid===copy.uuid && p.copyName===copy.name,'Wrong copy');
  }else assert(!p.virtualCopy && p.id===f.id && p.uuid===f.uuid,'Wrong master');
}
export function checkSettings(photo,values){
  const flat=Object.assign({},...Object.values(photo.settings));
  for(const [k,v] of Object.entries(values))assert.deepEqual(flat[k],v,photo.fileName+' readback '+k);
}
export function checkMasks(actual,expected){
  assert(!actual.needsAIUpdate && actual.masks?.length===expected.length,'Unexpected mask count or stale AI');
  for(const m of expected){
    const item=actual.masks.find(x=>x.name===m.name);
    assert(item?.active && item.components.some(c=>c.kind===m.kind),'Mask mismatch '+m.name);
    if(m.intersect){
      assert.deepEqual(item.components.map(c=>[c.kind,c.op,c.active,c.inverted]),
        [[m.kind,'add',true,false],[m.intersect.kind,'intersect',true,false]],'Invalid intersection '+m.name);
    }
    for(const [k,v] of Object.entries(m.set??{}))assert.equal(item.adjustments[k],v,m.name+' '+k);
  }
}
export function checkHealing(report,count){
  assert.equal(report.stored,count,'Unexpected number of repairs');
  const v=report.verify;
  assert.deepEqual(v.unexplained,[],'Unexpected changes outside repair');
  assert.equal(v.spots.length,count);
  const flagged=v.spots.filter(s=>s.flagged);
  assert.equal(flagged.length,v.flagged.length);
  for(const s of flagged)assert.equal(s.verdict,'nothing','Inspect misplaced retouch');
  return flagged.length>0;
}
export function journal(dir){
  mkdirSync(dir,{recursive:true});
  return async (name,input,operation)=>{
    assert(safe(name));
    const start=join(dir,name+'.started'),end=join(dir,name+'.json');
    const fingerprint=digest(input);
    if(existsSync(end)){
      const done=json(end);
      assert.equal(done.fingerprint,fingerprint,'Plan changed. Use a fresh revision');
      return done.result;
    }
    assert(!existsSync(start),'Interrupted write. Inspect '+start+' before recovering');
    put(start,{fingerprint,input});
    const result=await operation();
    put(end,{fingerprint,result});
    return result;
  };
}

export async function verifyCollection(call,collectionId,ids){
  const seen=[];
  while(seen.length<ids.length){
    const listing=await call('list_photos',{source:'collection',collectionId,offset:seen.length,limit:200});
    if(listing.total!==undefined)assert.equal(listing.total,ids.length,'Collection size changed');
    assert(listing.photos.length,'Incomplete collection page');
    seen.push(...listing.photos.map(p=>p.id));
  }
  assert.equal(seen.length,ids.length);
  assert.deepEqual(new Set(seen),new Set(ids),'Collection mismatch');
}

export async function sequence(plan,{call,status,local,overlap=false,auditRepairs=false}){
  validate(plan);
  const catalog=(await status()).catalog.path;
  const dir=join(local,'runs',plan.run);
  const step=journal(dir);
  const info=async id=>(await call('get_photo_info',{ids:[id]})).photos[0];
  await step('plan',{catalog,plan},async()=>true);
  const ids=[];
  // Keep writes serial. At most one previous copy can still be rendering.
  let pending=Promise.resolve(),failure;
  const drain=async()=>{await pending;if(failure)throw failure};
  try{
    for(const f of plan.frames){
      const name=plan.title+' - '+f.key;
      const onCatalog=async()=>assert.equal((await status()).catalog.path,catalog);
      await onCatalog();
      identity(await info(f.id),f);
      if(auditRepairs && !existsSync(join(dir,f.key+'-copy.json')) && !f.cleanRetouch){
        const inventory=await call('inspect_repairs',{id:f.id});
        assert.equal(inventory.count,0,f.key+' has existing repairs. Review before copying');
      }
      const copy=await step(f.key+'-copy',f,async()=>{
        const created=await call('create_virtual_copy',{ids:[f.id],name});
        assert.equal(created.copies.length,1);
        const p=await info(created.copies[0].id);
        const target={id:p.id,uuid:p.uuid,name};
        assert(target.uuid && target.uuid!==f.uuid);
        identity(p,f,target);
        return target;
      });
      const guard=async()=>{if(failure)throw failure;await onCatalog();identity(await info(copy.id),f,copy)};
      await guard();
      const id=copy.id, idsOne={ids:[id]};
      const write=(label,tool,input)=>step(f.key+'-'+label,{copy,tool,input},async()=>{
        await guard();
        return call(tool,input);
      });
      const read=async()=> (await call('get_develop_settings',idsOne)).photos[0];
      const proof=join(dir,f.key+'.jpg');
      const complete=join(dir,f.key+'-verified.json');
      const set={LensProfileEnable:1,AutoLateralCA:1,...f.set};
      if(!existsSync(complete)){
        if(f.cleanRetouch){
          const repairs=await write('repairs','clear_inherited_repairs',{id,key:f.key});
          assert.equal(repairs.after,0);
        }
        await write('reset','reset_settings',{...idsOne,groups:['exposure','tone','presence','toneCurve','colorMixer','colorGrading','calibration','effects']});
        const inherited=await step(f.key+'-inherited',copy,()=>call('list_masks',{id}));
        for(const [i,m] of inherited.masks.entries())await write('clear'+i,'delete_mask',{id,mask:m.id});
        if(f.resetCrop)await write('uncrop','set_crop',{...idsOne,ratio:'none'});
        await write('grade','set_develop_settings',{...idsOne,set});
        if(f.denoise){
          const input={id,amount:f.denoise};
          const applyDenoise=async()=>{
            let r;
            do{await guard();r=await call('denoise',input)}while(r.running);
            return r;
          };
          let result=await step(f.key+'-denoise',{copy,input},applyDenoise);
          // Lightroom can finish the inherited Enhance pass at its old strength.
          if(result.id===id && result.enhance?.denoise && result.enhance.amount!==f.denoise){
            result=await step(f.key+'-denoise-retry',{copy,input,observed:result.enhance.amount},applyDenoise);
          }
          assert(result.id===id&&result.enhance?.denoise&&result.enhance.amount===f.denoise,'Denoise not confirmed');
        }
        if(f.crop)await write('crop','set_crop',{...f.crop,...idsOne});
        for(const [i,{intersect,...m}] of (f.masks??[]).entries()){
          await write('mask'+i,'create_mask',{...m,...idsOne});
          if(intersect){
            const {kind,range,smoothness}=intersect;
            await write('intersection'+i,'combine_mask',{...idsOne,mask:m.name,op:'intersect',kind,range,smoothness});
          }
        }
        if(f.spots){
          const report=await write('heal','remove_spots',{id,spots:f.spots,verify:true});
          if(auditRepairs){
            if(checkHealing(report,f.spots.length))console.warn(f.key,'Faint change. Manual proof review required before export.');
          }else assert.equal(report.verify.flagged.length,0,'Inspect retouch');
        }
        await guard();
        const photo=await read(),masks=await call('list_masks',{id});
        checkSettings(photo,set);
        checkMasks(masks,f.masks??[]);
      }
      await drain();
      pending=(async()=>{
        if(!existsSync(complete)){
          await guard();
          if(auditRepairs && !f.spots){
            assert.equal((await call('inspect_repairs',{id})).count,0,'Unexpected active repair on '+f.key);
          }
          if(!existsSync(proof))await call('get_preview',{id,size:1800},proof);
          // A first render can populate the automatic lens profile on newly imported RAWs.
          const rendered=await read(),masks=await call('list_masks',{id}); checkMasks(masks,f.masks??[]);
          checkSettings(rendered,set);
          if(f.crop){
            const expected=json(join(dir,f.key+'-crop.json')).result.photos[0].settings;
            for(const [k,v] of Object.entries(expected))assert(Math.abs(rendered.settings.crop[k]-v)<0.001,'Crop readback '+k);
          }
          put(complete,{copy,photo:rendered,masks,sha256:hash(readFileSync(proof))});
        }
        const saved=json(complete);
        assert.equal(saved.sha256,hash(readFileSync(proof)),'Proof changed');
        const current=await read();
        assert.deepEqual(current.settings,saved.photo.settings,'Develop settings drifted');
        checkMasks(await call('list_masks',{id}),f.masks??[]);
        ids.push(id);
        console.log(f.key,id,'verified');
      })().catch(error=>{failure=error});
      if(!overlap)await drain();
    }
  }finally{await drain()}
  await status();
  await step('collection',ids,()=>call('create_collection',{name:plan.title,ids}));
  await verifyCollection(call,json(join(dir,'collection.json')).result.collection.id,ids);
}
