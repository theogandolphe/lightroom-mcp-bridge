/** Runs the real command line against the real bridge server and a fake Lightroom.
 * CLB_HOME points at a temporary folder, so an open Lightroom is never touched. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {FakeLightroom} from '../server/test/fake-lightroom.ts';

const here=import.meta.dirname,server=join(here,'..','server');
const catalog=resolve(tmpdir(),'Invented.lrcat');

async function lightroom(t){
  const fake=new FakeLightroom();
  fake.handlers.status=()=>({lrVersion:'16.0',module:'library',catalog:{name:'Invented',path:catalog}});
  await fake.start();
  t.after(async()=>{await fake.stop();rmSync(fake.home,{recursive:true,force:true})});
  return fake;
}
const settings=(home,extra={})=>{
  const env={...process.env,CLB_HOME:home,CLB_PS_PORT:'0',...extra};
  if(!('EDIT_CATALOG' in extra))delete env.EDIT_CATALOG;
  return env;
};
function studio(args,env){
  return new Promise((done,fail)=>{
    const child=spawn(process.execPath,[join(here,'studio.mjs'),...args],{env});
    let out='',err='';
    child.stdout.on('data',b=>out+=b);
    child.stderr.on('data',b=>err+=b);
    child.on('error',fail);
    child.on('close',code=>done({code,out,err}));
  });
}

test('explain the commands and never guess a catalog',async()=>{
  const home=mkdtempSync(join(tmpdir(),'studio-'));
  try{
    const [help,unknown,missing]=await Promise.all([[],['publish'],['status']].map(a=>studio(a,settings(home))));
    assert.equal(help.code,0);
    assert.match(help.out,/Usage/);
    assert.equal(unknown.code,1);
    assert.equal(missing.code,1);
    assert.match(missing.err,/Set EDIT_CATALOG/);
  }finally{rmSync(home,{recursive:true,force:true})}
});

test('read through the bridge, but only from the expected catalog',async t=>{
  const fake=await lightroom(t);
  const good=await studio(['status'],settings(fake.home,{EDIT_CATALOG:catalog}));
  assert.equal(good.code,0,good.err);
  assert.match(good.out,/Invented/);
  const other=await studio(['status'],settings(fake.home,{EDIT_CATALOG:join(tmpdir(),'Other.lrcat')}));
  assert.equal(other.code,1);
  assert.match(other.err,/another catalog open/);
  assert(!fake.names().some(n=>/create|set|delete|export/.test(n)),'Unexpected write');
});

test('the proof server adds two tools to the bridge and counts active repairs',async t=>{
  const fake=await lightroom(t);
  fake.handlers.get_develop_settings=({ids})=>({photos:ids.map(id=>({id,settings:{RetouchAreas:[{Opacity:1,opacity:1},{Opacity:0,opacity:0}]}}))});
  const req=createRequire(join(server,'package.json'));
  const load=name=>import(pathToFileURL(req.resolve('@modelcontextprotocol/client'+name)));
  const {Client}=await load(''),{StdioClientTransport}=await load('/stdio');
  const start=async entry=>{
    const client=new Client({name:'test',version:'0'});
    await client.connect(new StdioClientTransport({command:process.execPath,args:entry,cwd:server,env:settings(fake.home),stderr:'ignore'}));
    return client;
  };
  const names=async c=>(await c.listTools()).tools.map(x=>x.name);
  const plain=await start([join(server,'dist','index.js')]);
  const base=await names(plain);
  await plain.close();
  const proof=await start([join(here,'proof-server.mjs'),fake.home]);
  try{
    assert.deepEqual((await names(proof)).filter(n=>!base.includes(n)).sort(),['clear_inherited_repairs','inspect_repairs']);
    const {structuredContent}=await proof.callTool({name:'inspect_repairs',arguments:{id:7}});
    assert.deepEqual(structuredContent,{id:7,count:1});
  }finally{await proof.close()}
});
