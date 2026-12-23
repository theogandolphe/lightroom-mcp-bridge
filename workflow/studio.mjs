/** Command line for the Lightroom side of the workflow. Starts the bridge server and speaks MCP to it. */
import {sequence} from './engine.mjs';
import {createRequire} from 'node:module';
import {resolve,join} from 'node:path';
import {readFileSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const usage=`Usage
  node studio.mjs project <folder> check|develop|export|photoshop|inspect [label]
  node studio.mjs project <folder> collections <delivery folder> <collection set name>
  node studio.mjs project <folder> finish <label> <plan.json>
  node studio.mjs sequence <plan.json> [--overlap]
  node studio.mjs read <tool> <json arguments>
  node studio.mjs status | photoshop
The project names its catalog. Every other command needs EDIT_CATALOG, the full path of the .lrcat file.`;
const args=process.argv.slice(2);
if(!['project','sequence','read','status','photoshop'].includes(args[0])){
  console.log(usage);
  process.exit(args.length?1:0);
}
const here=import.meta.dirname;
const server=resolve(process.env.EDIT_SERVER ?? join(here,'..','server'));
const local=join(here,'.local');
const read=f=>JSON.parse(readFileSync(f,'utf8'));
const work=args[0]==='project'?(await import('./project.mjs')).project(args[1]):null;
const catalog=work?.album.catalog ?? process.env.EDIT_CATALOG;
if(!catalog) throw Error('Set EDIT_CATALOG to the full path of the Lightroom catalog to work on');

const req=createRequire(join(server,'package.json'));
const load=name=>import(pathToFileURL(req.resolve('@modelcontextprotocol/client'+name)));
const {Client}=await load('');
const {StdioClientTransport}=await load('/stdio');
const client=new Client({name:'studio',version:'0.1.0'});
async function call(name,input={},file){
  const result=await client.callTool({name,arguments:input},{timeout:150000});
  const msg=result.content.filter(b=>b.type==='text').map(b=>b.text).join('\n');
  if(result.isError) throw Error(msg);
  if(file){
    const b=result.content.find(b=>b.type==='image');
    if(!b) throw Error(msg);
    writeFileSync(file,Buffer.from(b.data,'base64'),{flag:'wx'});
  }
  return result.structuredContent ?? msg;
}
async function status(){
  const state=await call('lr_status');
  if(!state.connected) throw Error(state.error?.message ?? 'Lightroom is not reachable');
  if(resolve(state.lightroom.catalog.path)!==resolve(catalog)) throw Error('Lightroom has another catalog open. Expected '+resolve(catalog));
  return state.lightroom;
}
const plan=args[0]==='sequence'?read(args[1]):null;
const entry=plan||work&&args[2]==='develop'
  ? [join(here,'proof-server.mjs'),resolve(work?.local??local,'runs',work?.run??plan.run)]
  : [join(server,'dist/index.js')];
try{
  await client.connect(new StdioClientTransport({command:process.execPath,args:entry,cwd:server,env:process.env,stderr:'ignore'}));
  const state=await status();
  if(work&&args[2]==='collections') await (await import('./collections.mjs')).collections(work,args[3],args[4],{call,status});
  else if(work&&args[2]==='finish') await (await import('./finish.mjs')).finish(work,args[3],args[4],{call,status});
  else if(work) await (await import('./project.mjs')).execute(work,args[2],{call,status,label:args[3]});
  else if(plan) await sequence(plan,{call,status,local,auditRepairs:true,overlap:args.includes('--overlap')});
  else if(args[0]==='photoshop') console.log(JSON.stringify(await call('ps_status')));
  else if(args[0]==='read'){
    if(!['list_photos','get_photo_info','get_develop_settings','list_masks','list_collections','get_crop'].includes(args[1])) throw Error('Unsupported read');
    console.log(JSON.stringify(await call(args[1],JSON.parse(args[2]))));
  } else console.log(state);
}finally{await client.close()}
