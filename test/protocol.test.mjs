import test from 'node:test';
import assert from 'node:assert/strict';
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
    call('run',{...write,...JSON.parse('{"__proto__":{}}')})]) {
    assert.ok((await rpc(bad)).error);
  }
  assert.equal(count,0);
});

test('compact mode cannot infer write authority or accept unused parameters', async () => {
  let count = 0;
  const rpc = await ready(true, async () => {count++; return {};});
  for (const args of [write,{ref,args:{}},{ref,mode:'write'},{...write,mode:'read'},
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
