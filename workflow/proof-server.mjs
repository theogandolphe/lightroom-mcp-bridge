/** Local extension of the installed MCP server. Limit spot resets to the
 * verified copy created by the active run, never the source or an older copy. */
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {existsSync,readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {identity} from './engine.mjs';

const req=createRequire(join(process.cwd(),'package.json'));
const load=name=>import(pathToFileURL(join(process.cwd(),'dist',name+'.js')));
const {StdioServerTransport}=await import(pathToFileURL(req.resolve('@modelcontextprotocol/server/stdio')));
const z=await import(pathToFileURL(req.resolve('zod')));
const {LrClient}=await load('lr/client'),{loadConfig,SERVER_NAME,SERVER_VERSION}=await load('config');
const {createLogger}=await load('log'),{PsLink}=await load('ps/link'),{createServer}=await load('server');
const {EditSession}=await load('session'),{readSettings,applyRawSettings}=await load('tools/develop');
const {textResult}=await load('tools/context');
const config=loadConfig(),log=createLogger(config.home,config.logLevel);
class ProofClient extends LrClient {
  request(command,payload,options){
    if(['export_previews','create_virtual_copy'].includes(command))options={...options,timeoutMs:Math.max(120000,options?.timeoutMs??0)};
    return super.request(command,payload,options);
  }
}
const client=new ProofClient({...config,log,clientName:SERVER_NAME,clientVersion:SERVER_VERSION});
const ps=new PsLink({...config,log,serverVersion:SERVER_VERSION});
const session=new EditSession(),ctx={client,config,log,ps,session};
const server=createServer(ctx);
const dir=process.argv[2];
const read=file=>JSON.parse(readFileSync(join(dir,file),'utf8'));
async function countRepairs(id){
  const [p]=await readSettings(ctx,[id],['RetouchAreas']);
  assert.equal(p.id,id);
  const areas=p.settings.RetouchAreas??[];
  assert(Array.isArray(areas)||Object.keys(areas).length===0);
  return Array.from(areas).filter(a=>a.Opacity!==0||a.opacity!==0).length;
}
server.registerTool('inspect_repairs',{
  description:'Count active Lightroom spot repairs without modifying the photo.',
  inputSchema:z.strictObject({id:z.number().int()})
},async({id})=>textResult('Active repairs',{id,count:await countRepairs(id)}));
server.registerTool('clear_inherited_repairs',{
  description:'Clear legacy spot repairs on one journaled new Lightroom proof.',
  inputSchema:z.strictObject({id:z.number().int(),key:z.string().regex(/^[a-zA-Z0-9_-]+$/)})
},async({id,key})=>{
  const {catalog,plan}=read('plan.started').input;
  const f=plan.frames.find(x=>x.key===key);
  const target=read(key+'-copy.json').result;
  assert(f.cleanRetouch && target.id===id && target.name===plan.title+' - '+key);
  const state=await client.request('status',{});
  assert.equal(state.catalog.path,catalog);
  const {photos}=await client.request('get_photo_info',{ids:[id]});
  identity(photos[0],f,target);
  assert(!existsSync(join(dir,key+'-verified.json')) && !existsSync(join(dir,key+'-repairs.json')));
  const count=()=>countRepairs(id);
  const before=await count();
  if(before)await applyRawSettings(ctx,session,[{id,settings:{RetouchAreas:[]}}],'Restore camera scene on proof');
  if(await count()){
    // Some Lightroom versions keep the last repair on an empty-table write.
    // Replace that list with an invisible marker outside the proof crop.
    const {buildSpot}=await load('retouch/spots');
    const marker=buildSpot({type:'clone',center:[.001,.001],source:[.005,.005],radius:.0005,opacity:0});
    await applyRawSettings(ctx,session,[{id,settings:{RetouchAreas:[marker]}}],'Disable inherited repair on proof');
  }
  const after=await count();
  assert.equal(after,0,'Previous repairs remain');
  return textResult('Checked repairs',{id,before,after});
});
process.stdin.on('close',()=>{client.close();ps.close();setTimeout(()=>process.exit(0),300).unref()});
await server.connect(new StdioServerTransport());
