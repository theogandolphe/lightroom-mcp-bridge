import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import {resolve,join,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {journal} from './engine.mjs';

const read=p=>JSON.parse(readFileSync(p,'utf8'));
const hash=p=>createHash('sha256').update(readFileSync(p)).digest('hex');

export function validateFinish(spec,item){
  assert(/^[a-z0-9-]{1,24}$/.test(spec.revision)&&spec.sha256===item.hash&&spec.copy===item.copy,'Wrong finish source');
  const names=new Set();
  for(const group of ['spots','light']){
    for(const row of spec[group]??[]){
      const [name,x,y,w,h,amount,feather]=row;
      assert(typeof name==='string'&&name.trim()&&!names.has(name)&&row.length===(group==='light'?7:5));
      names.add(name);
      assert([x,y,w,h].every(Number.isFinite)&&x>=0&&y>=0&&w>0&&h>0&&x+w<=1&&y+h<=1,'Invalid area');
      if(group==='light')assert(Number.isInteger(amount)&&Math.abs(amount)<=50&&amount!==0&&Number.isInteger(feather)&&feather>0&&feather<=1000);
      else assert(w*h<=.005,'Review large repairs individually');
    }
  }
  assert(names.size,'Empty finish');
}
export function verifyLayers(layers,spec){
  const children=layers.filter(l=>l.depth===1);
  assert.equal(children.length,(spec.light?.length??0)+(spec.spots?.length??0));
  assert.equal(layers.filter(l=>l.visible&&l.isBackground).length,1);
  for(const [items,kind] of [[spec.light,'curves'],[spec.spots,'pixel']]){
    for(const [name] of items??[]){
      assert(children.some(l=>l.kind===kind&&l.visible&&l.name.endsWith(' '+name)&&
        (kind==='pixel'||l.blendMode==='luminosity')),'Missing layer '+name);
    }
  }
}

export async function finish(p,label,plan,{call,status}){
  const spec=read(plan)[label];
  const ledger=join(p.local,'release',p.run);
  const item=read(join(ledger,'delivery.json')).result.find(x=>x.source===label);
  assert(item&&p.frames.some(f=>f.c.label===label&&f.c.key===item.key));
  validateFinish(spec,item);
  assert.deepEqual(read(join(ledger,'cut.started')).input.cut,p.cut);
  assert.equal(hash(item.path),item.hash);
  const master=read(join(ledger,'photoshop-'+label+'.json')).result;
  const handoff=read(join(ledger,'photoshop-'+label+'.started')).input;
  assert.deepEqual(handoff.ids,[item.copy],'Wrong Photoshop handoff');
  assert(handoff.bit_depth===16&&handoff.color_space==='ProPhotoRGB'&&handoff.format==='psd');
  assert.equal(hash(master.path),master.hash);
  const dir=join(ledger,'finish-'+spec.revision+'-'+label),step=journal(dir);
  const target=join(dirname(master.path),label+' - '+spec.revision+'.psd');
  const find=async path=>(await call('ps_status')).photoshop.documents.find(d=>d.path&&resolve(d.path)===resolve(path));
  const done=await step('layers',{master,spec,target},async()=>{
    assert(!existsSync(target),'Destination exists');
    const d=await find(master.path);
    assert(d?.saved&&d.claimed&&d.layerCount===1&&d.bitsPerChannel==='bitDepth16'&&d.colorProfileName==='ProPhoto RGB','Open the clean project PSD first');
    const doc=d.id;
    const pic=(tool,params,key)=>call(tool,{doc,...params},join(dir,key+'.jpg'));
    await pic('ps_get_preview',{size:2200},'before');
    for(const [i,[name,x,y,w,h]] of (spec.spots??[]).entries())
      await pic('ps_remove',{name,area:{x,y,w,h},expand:3,method:'content_aware'},'spot'+i);
    if(spec.light?.length)await pic('ps_dodge_burn',{blend:'luminosity',areas:spec.light.map(([name,x,y,w,h,amount,feather])=>({name,area:{x,y,w,h},amount,feather}))},'light');
    await pic('ps_get_preview',{size:2200},'after');
    assert(!existsSync(target));
    await call('ps_save',{doc,path:target});
    const saved=await find(target);
    assert(saved?.id===doc&&saved.saved&&saved.width===d.width&&saved.height===d.height);
    return {path:target,hash:hash(target),width:d.width,height:d.height,layers:(await call('ps_list_layers',{doc})).layers};
  });
  verifyLayers(done.layers,spec);
  assert.equal(hash(done.path),done.hash);
  assert.equal(hash(master.path),master.hash);
  await status();
  const id=await step('catalog',done,async()=>{
    const result=await call('add_to_catalog',{files:[{path:target}]});
    assert.deepEqual(result.failed,[]);
    return [...result.added,...result.existed].find(r=>resolve(r.path)===resolve(target)).id;
  });
  const [photo]=(await call('get_photo_info',{ids:[id]})).photos;
  assert(photo.online&&photo.id===id&&resolve(photo.path)===resolve(target));
  const args={ids:[id],parent:dir,folder:'Full',format:'jpeg',quality:95,metadata:'copyright',color_space:'sRGB',sharpen:'screen'};
  const file=await step('proof',args,async()=>{
    let out;
    do{await status();out=await call('export_photos',args)}while(out.running);
    assert.deepEqual(out.failed,[]);
    assert(out.exported.length===1&&out.exported[0].id===id);
    const path=out.exported[0].path;
    return {path,hash:hash(path),id};
  });
  assert.equal(hash(file.path),file.hash);
  console.log(label,id,target);
}
