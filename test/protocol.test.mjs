import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.mjs';
import {createProtocol} from '../src/protocol.mjs';

const request = (method, params = {}, id = 0) => ({jsonrpc:'2.0', method, params, id});
const initialized = {jsonrpc:'2.0', method:'notifications/initialized'};
const hello = (protocolVersion = '2025-11-25') => request('initialize', {
  protocolVersion, capabilities:{}, clientInfo:{name:'test', version:'1'}
});
const call = (name, args) => request('tools/call', {name:'capabilities.' + name, arguments:args});
const ref = 'host.files.edit';
const write = {ref, target:'Atlas-7', operationId:'edit-12345678'};
const make = (compact = false, dispatch = async (name, args) => ({name,args})) =>
  createProtocol({machine:'Atlas-7', compact, dispatch});
async function ready(...options) {
  const rpc = make(...options);
  assert.ok((await rpc(hello())).result);
  assert.equal(await rpc(initialized), undefined);
  return rpc;
}

const modernVersion = '2026-07-28';
const versionKey = 'io.modelcontextprotocol/protocolVersion';
const abilitiesKey = 'io.modelcontextprotocol/clientCapabilities';
const infoKey = 'io.modelcontextprotocol/serverInfo';
const modern = (method,params = {},version = modernVersion) => request(method,{
  ...params,_meta:{[versionKey]:version,[abilitiesKey]:{}}
});
const wireBytes = response => Buffer.byteLength(JSON.stringify(response)) + 1;

test('modern discovery, caching, metadata and direct tools agree with legacy profiles', async () => {
  for (const compact of [false,true]) {
    const rpc = make(compact);
    const {result:discovery} = await rpc(modern('server/discover'));
    assert.deepEqual(discovery.supportedVersions,[modernVersion,'2025-11-25','2025-06-18']);
    const {result:direct} = await make(compact)(modern('tools/list'));
    const {result:ping} = await rpc(modern('ping'));
    const call = modern('tools/call',{name:'capabilities.search',arguments:{query:'test'}});
    const {result:found} = await rpc(call);
    const {result:legacy} = await rpc(hello());
    await rpc(initialized);
    assert.deepEqual(direct.tools,(await rpc(request('tools/list'))).result.tools);
    assert.deepEqual(discovery.capabilities,legacy.capabilities);
    for (const result of [discovery,direct,ping,found]) {
      assert.equal(result.resultType,'complete');
      assert.deepEqual(result._meta[infoKey],legacy.serverInfo);
    }
    for (const result of [discovery,direct]) {
      assert.equal(result.ttlMs,0);
      assert.equal(result.cacheScope,'private');
    }
    assert.deepEqual(JSON.parse(found.content[0].text),found.structuredContent);
  }
});

test('modern version and metadata failures never dispatch through an initialized legacy connection', async () => {
  let count = 0;
  const rpc = await ready(false,async () => {count++; return {};});
  const params = call('run',write).params;
  const {error} = await rpc(modern('tools/call',params,'2099-01-01'));
  assert.equal(error.code,-32022);
  assert.deepEqual(error.data,{supported:[modernVersion,'2025-11-25','2025-06-18'],requested:'2099-01-01'});
  for (const bad of [
    request('server/discover'),
    modern('server/discover',{unexpected:true}),
    request('tools/call',{...params,_meta:{[versionKey]:modernVersion}}),
    request('tools/call',{...params,_meta:{[abilitiesKey]:{}}})
  ]) assert.equal((await rpc(bad)).error.code,-32602);
  assert.equal(count,0);
});

test('unavailable diagnostics distinguish a stale observation from a configured or unidentified peer', async () => {
  const lastSeen = new Date(Date.now()-10000).toISOString();
  for (const observation of [
    {machine:'Borealis_2',connected:false,lastSeen},{machine:'Borealis_2'},{machine:'remote'}
  ]) {
    const rpc = createProtocol({machine:'Atlas-7',getPeerObservation:()=>observation,dispatch:async()=>{
      throw Object.assign(new Error('private detail'),{code:'PEER_UNAVAILABLE',stack:'private stack'});
    }});
    const ref = 'remote.mcp.heart';
    const {result} = await rpc(modern('tools/call',{name:'capabilities.read',arguments:{ref}}));
    const details = result.structuredContent;
    assert.equal(result.isError,true);
    assert.equal(details.machine,observation.machine==='remote'?null:observation.machine);
    assert.equal(details.ref,ref);
    assert.equal(details.reason,details.machine?'PEER_LINK_UNAVAILABLE':'PEER_NOT_IDENTIFIED');
    assert.equal(details.freshness.status,observation.lastSeen?'stale':'unknown');
    assert.equal(details.freshness.observedAt,observation.lastSeen??null);
    if (observation.lastSeen) assert.ok(details.freshness.ageMs>=10000);
    else assert.equal(details.freshness.ageMs,null);
    assert.ok(details.nextAction);
    assert.doesNotMatch(JSON.stringify(result),/private detail|private stack/);
  }
});

for (const compact of [false,true]) test('Windows inventory refusals give safe local guidance, compact='+compact,async()=>{
  const ref = 'host.process.list';
  for (const [code,action] of [['WINDOWS_REQUIRED',/Windows/],['WINDOWS_PROVIDER_REQUIRED',/package/i]]) {
    const rpc = await ready(compact,async()=>{
      throw Object.assign(new Error('C:\private\provider.exe'),{code,stack:'secret stack'});
    });
    const args = {ref,maxResponseBytes:1024};
    const request = compact ? call('define',{...args,mode:'read'}) : call('read',args);
    for (const message of [request,modern('tools/call',request.params)]) {
      const response = await rpc(message);
      const {result} = response;
      assert.equal(result.isError,true);
      const details = result.structuredContent;
      assert.equal(details.code,code);
      assert.equal(details.reason,code);
      assert.equal(details.machine,'Atlas-7');
      assert.equal(details.ref,ref);
      assert.equal(details.freshness.status,'fresh');
      assert.equal(details.freshness.ageMs,0);
      assert.ok(Number.isFinite(Date.parse(details.freshness.observedAt)));
      assert.match(details.nextAction,action);
      assert.deepEqual(JSON.parse(result.content[0].text),details);
      assert.doesNotMatch(JSON.stringify(result.content),/private|secret|provider\.exe|stack/i);
      assert.ok(wireBytes(response)<=1024);
    }
  }
});

test('byte budget includes the request ID, escaping and final newline', async () => {
  let payload = '雪🌍"\\\n';
  let count = 0;
  const rpc = await ready(false,async () => {count++; return {payload};});
  const requestId = 'request "🌍\\';
  const read = (budget,id = requestId) => rpc({...call('read',{ref,maxResponseBytes:budget}),id});
  const base = wireBytes(await read(6144));
  payload += 'a'.repeat(2500);
  const exact = base + 5000;
  const success = await read(exact);
  assert.equal(wireBytes(success),exact);
  assert.deepEqual(JSON.parse(success.result.content[0].text),{payload});
  const oversized = await read(exact-1);
  assert.ok(wireBytes(oversized)<=exact-1);
  assert.equal(oversized.result.isError,true);
  assert.equal(oversized.result.structuredContent.code,'RESULT_TOO_LARGE');
  const longId = 'x'.repeat(1100);
  const bad = await read(1024,longId);
  assert.equal(bad.id,longId);
  assert.equal(bad.error.code,-32602);
  assert.equal(count,3);
});

test('bounded file pages reconstruct escaped Unicode and raw bytes through both profiles', async t => {
  const dir = mkdtempSync(join(tmpdir(),'d01-ranges-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,'source.txt');
  const original = Buffer.from('雪🌍"\\\n'.repeat(1200));
  writeFileSync(path,original);
  for (const compact of [false,true]) {
    const app = createApp({machine:'Atlas-7',stateDir:join(dir,String(compact)),compact});
    try {
      for (const encoding of ['utf8','base64']) {
        let offset = 0;
        const parts = [];
        while (offset<original.length) {
          const args = {ref:'host.file.read',maxResponseBytes:1024,args:{path,offset,encoding,length:65536}};
          const params = compact ? call('define',{...args,mode:'read'}).params : call('read',args).params;
          const response = await app.handle(modern('tools/call',params));
          assert.ok(wireBytes(response)<=1024);
          const {result} = response;
          assert.equal(result.isError,undefined);
          const page = result.structuredContent;
          assert.equal(page.offset,offset);
          const part = Buffer.from(page.data,encoding);
          assert.ok(part.length>0);
          assert.equal(part.length,page.bytes);
          parts.push(part);
          offset += page.bytes;
          assert.equal(page.eof,offset===original.length);
        }
        assert.deepEqual(Buffer.concat(parts),original);
      }
    } finally {app.close();}
  }
});

test('dynamic peer identity applies to compact write schemas and validation on the same connection',async()=>{
  let peer='Borealis_2';
  const rpc=createProtocol({machine:'Atlas-7',compact:true,getPeerId:()=>peer,dispatch:async()=>({ok:true})});
  await rpc(hello());
  await rpc(initialized);
  const targets=async()=>{
    const schema=(await rpc(request('tools/list'))).result.tools[1].inputSchema;
    assert.deepEqual(schema.properties.target.enum,schema.oneOf[2].properties.target.enum);
    return schema.properties.target.enum;
  };
  assert.deepEqual(await targets(),['Atlas-7','Borealis_2']);
  peer='Cygnus';
  assert.deepEqual(await targets(),['Atlas-7','Cygnus']);
  assert.equal((await rpc(call('define',{...write,mode:'run',target:'Borealis_2'}))).error.code,-32602);
  peer='';
  assert.deepEqual(await targets(),['Atlas-7']);
});

test('strict lifecycle, negotiation and ping', async () => {
  for (const version of ['2025-06-18','2025-11-25','unknown']) {
    const rpc = make();
    assert.deepEqual(await rpc(request('ping', {}, 'p')), {jsonrpc:'2.0', id:'p', result:{}});
    assert.equal(await rpc(initialized), undefined);
    assert.ok((await rpc(request('tools/list'))).error);
    assert.equal((await rpc(request('initialize'))).error.code, -32602);
    const {result} = await rpc(hello(version));
    assert.equal(result.protocolVersion, version === 'unknown' ? '2025-11-25' : version);
    assert.match(result.serverInfo.name, /Atlas-7/);
    assert.deepEqual(result.capabilities, {tools:{}});
    assert.ok((await rpc(request('tools/list'))).error);
    assert.ok((await rpc(hello())).error);
    await rpc(initialized);
    assert.ok((await rpc(request('tools/list'))).result);
  }
});

test('catalog and successful calls agree in both modes', async () => {
  for (const compact of [false,true]) {
    const rpc = await ready(compact);
    const names = compact ? ['search','define'] : ['search','describe','read','run'];
    const {tools} = (await rpc(request('tools/list'))).result;
    assert.deepEqual(tools.map(t => t.name), names.map(n => 'capabilities.'+n));
    for (const {inputSchema} of tools) {
      assert.equal(inputSchema.type,'object');
      assert.equal(inputSchema.additionalProperties,false);
    }
    const calls = compact ?
      [['define',{ref}],['define',{ref, mode:'read'}],['define',{...write,mode:'run'}]] :
      [['describe',{ref}],['read',{ref,args:{path:'abc'}}],['run',write]];
    for (const [name,args] of [['search',{query:'file'}], ...calls]) {
      const {result} = await rpc(call(name,args));
      assert.deepEqual(result.structuredContent, {name:'capabilities.'+name,args});
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    }
  }
});

test('invalid envelopes, notifications and malformed parameters never dispatch', async () => {
  let count = 0;
  const rpc = await ready(false, async () => { count++; return {}; });
  for (const bad of [null,[],{},false,request('ping',{},null),request('ping',{},1.1),
    {...request('ping'),jsonrpc:'1.0'}, {...request('ping'), extra:1}]) {
    assert.equal((await rpc(bad)).error.code,-32600);
  }
  const notification = call('run',write);
  delete notification.id;
  assert.equal(await rpc(notification), undefined);
  assert.equal((await rpc(request('unknown'))).error.code,-32601);
  for (const bad of [request('tools/list',{cursor:'invalid'}), request('tools/call',null),
    request('tools/call',{...call('run',write).params,other:1}),
    call('define',{ref}),call('search',{query:' '}),call('search',{query:'x',limit:0}),
    call('read',{ref,args:[]}),call('read',{...write}),call('describe',{ref:'host.remote.x'}),
    call('run',{ref}),call('run',{...write,operationId:''}),call('run',{...write,target:'other'}),
    call('run',{...write,maxResponseBytes:1024}),call('read',{ref,maxResponseBytes:1023}),
    call('run',{...write,...JSON.parse('{"__proto__":{}}')})]) {
    assert.ok((await rpc(bad)).error);
  }
  assert.equal(count,0);
});

test('compact mode cannot infer write authority or accept unused parameters', async () => {
  let count = 0;
  const rpc = await ready(true, async () => {count++; return {};});
  for (const args of [write,{ref,args:{}},{ref,mode:'write'},{...write,mode:'read'},
    {...write,mode:'run',maxResponseBytes:1024},{ref,maxResponseBytes:1024},
    {ref,mode:'run',target:'Atlas-7'},{ref,mode:'run',operationId:write.operationId}]) {
    assert.ok((await rpc(call('define',args))).error);
  }
  assert.ok((await rpc(call('run',write))).error);
  assert.equal(count,0);
});

test('tool errors only expose safe codes', async () => {
  for (const code of ['PEER_UNAVAILABLE','secret:123',undefined]) {
    const rpc = await ready(false,async () => {throw Object.assign(new Error('secret'),{code});});
    const response = await rpc(call('read',{ref}));
    assert.equal(response.result.isError,true);
    assert.doesNotMatch(JSON.stringify(response),/secret|stack/);
    if (code === 'PEER_UNAVAILABLE') assert.match(response.result.content[0].text,/PEER_UNAVAILABLE/);
  }
});

test('published schemas cannot be mutated to weaken validation on either connection', async () => {
  const compact = await ready(true);
  const standard = await ready(false);
  const {tools} = (await compact(request('tools/list'))).result;
  tools[0].inputSchema.properties.limit.maximum = 999;
  for (const rpc of [compact,standard]) {
    assert.ok((await rpc(call('search',{query:'file',limit:50}))).result);
    assert.equal((await rpc(call('search',{query:'file',limit:51}))).error.code,-32602);
    assert.equal((await rpc(call('search',{query:'file',limit:1.5}))).error.code,-32602);
  }
  assert.ok((await compact(call('define',{ref, mode:'describe'}))).result);
  for (const operationId of ['a'.repeat(129),'a b','../file',22]) {
    assert.equal((await standard(call('run',{...write,operationId}))).error.code,-32602);
  }
});

test('invalid initialized notification cannot advance a connection', async () => {
  const rpc = make();
  await rpc(hello());
  assert.equal(await rpc({...initialized,params:{unexpected:true}}),undefined);
  assert.ok((await rpc(request('tools/list'))).error);
  await rpc({...initialized,params:{_meta:{}}});
  assert.ok((await rpc(request('tools/list'))).result);
});
