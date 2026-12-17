import test, { after, mock } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import tls from 'node:tls'

const endpoint='https://probe.example.org/fixture-private-route'
const otherEndpoint='https://other.example.net/other-private-route'
const privateMarker='synthetic-private-web-value'
const address='93.184.216.34'
const record={address,family:4}
const machine='Web-Fixture'
const ref='host.web.status'
const context={getWebEndpoint:()=>endpoint}
const inputs=[endpoint,otherEndpoint].map(value=>new URL(value))
const sensitive=[privateMarker,address,...inputs.flatMap(url=>[url.hostname,url.pathname])]
const hasPrivate=value=>sensitive.some(needle=>value.includes(needle))

let active, outsideFixture=0
const guards=[]
const patch=(object,name,implementation)=>guards.push(mock.method(object,name,implementation))
function unexpected(label) {
  if (active) active.unexpected++
  else outsideFixture++
  throw new Error(label)
}
const notStubbed=()=>unexpected('unexpected network entry point')

// Install before loading production modules. Even alternative HTTP or socket entry points fail closed.
for (const mod of [http,https]) {
  patch(mod,'get',notStubbed)
  if (mod===http) patch(mod,'request',notStubbed)
}
for (const [mod,name] of [[net,'connect'],[net,'createConnection'],[net.Socket.prototype,'connect'],[tls,'connect'],[globalThis,'fetch']]) {
  patch(mod,name,notStubbed)
}
for (const source of [dns,dns.promises,dns.Resolver.prototype,dns.promises.Resolver.prototype]) {
  for (const name of Object.getOwnPropertyNames(source)) {
    if (/^(?:lookup|resolve|reverse)/.test(name) && typeof source[name]==='function' && (source!==dns || name!=='lookup')) {
      patch(source,name,notStubbed)
    }
  }
}

patch(dns,'lookup',(hostname,options,callback)=>{
  if (!active || !active.routes.some(url=>url.hostname===hostname) || options?.family!==4 || options.all!==true ||
    typeof callback!=='function') unexpected('unexpected DNS lookup')
  const query={hostname,reply:(error=null,answers=[record])=>callback(error,answers)}
  active.queries.push(query)
  const {resolve}=active
  queueMicrotask(()=>resolve(query))
})

patch(https,'request',(options,onResponse)=>{
  const fixture=active
  const route=fixture?.routes.find(url=>url.hostname===options?.hostname)
  const headers=Object.keys(options?.headers??{}).map(name=>name.toLowerCase())
  if (!route || typeof onResponse!=='function' || options.path!==route.pathname ||
    options.method!=='HEAD' || (options.port??443)!==443 || options.agent!==false || options.servername!==route.hostname ||
    options.minVersion!=='TLSv1.2' || options.rejectUnauthorized!==true || options.checkServerIdentity!==undefined ||
    options.family!==4 || options.autoSelectFamily!==false || typeof options.lookup!=='function' ||
    options.maxHeaderSize!==8192 || options.socketPath!==undefined || options.auth!==undefined ||
    options.cert!==undefined || options.key!==undefined || options.pfx!==undefined || options.ca!==undefined ||
    headers.some(name=>!['accept','connection'].includes(name))) unexpected('unexpected HTTPS request options')

  const request=new EventEmitter()
  const call={route,request,ended:false,didPin:false}
  fixture.requests.push(call)
  request.on('error',()=>{})
  request.destroyed=false
  request.write=()=>unexpected('attempted to send an HTTPS body')
  request.destroy=error=>{
    if (!request.destroyed) {
      request.destroyed=true
      call.response?.destroy(error)
      queueMicrotask(()=>{
        if (error) request.emit('error',error)
        request.emit('close')
      })
    }
    return request
  }
  request.end=(...args)=>{
    if (call.ended || args.length) unexpected('unexpected HTTPS request body or restart')
    call.ended=true
    queueMicrotask(()=>{
      if (request.destroyed) return
      const all=fixture.useAllLookup
      options.lookup(route.hostname,{family:4,all},(error,ip,family)=>{
        const pinned=all?Array.isArray(ip) && ip.length===1 && ip[0].address===address && ip[0].family===4:
          ip===address && family===4
        if (error || !pinned) unexpected('HTTPS connection did not pin the validated address')
        call.didPin=true
        fixture.serve(call)
      })
    })
    return request
  }
  call.fail=code=>request.destroy(Object.assign(new Error(privateMarker),{code,path:route.pathname,address}))
  call.respond=({statusCode=200,protocol='TLSv1.3',authorized=true}={})=>{
    if (request.destroyed) return
    const response=new PassThrough()
    response.on('error',()=>{})
    response.on('newListener',event=>{
      if (event==='data' || event==='readable') unexpected('attempted to read an HTTPS response body')
    })
    const socket={authorized,getProtocol:()=>protocol}
    request.socket=socket
    Object.assign(response,{statusCode,statusMessage:privateMarker,socket,
      headers:{location:`https://redirect.example.org/${privateMarker}`,authorization:privateMarker,
        'set-cookie':[privateMarker]},body:privateMarker})
    call.response=response
    onResponse(response)
  }
  return request
})

syncBuiltinESMExports()
after(()=>{
  try { assert.equal(outsideFixture,0,'network attempted outside a mocked fixture') }
  finally {
    for (const method of guards.toReversed()) method.mock.restore()
    syncBuiltinESMExports()
  }
})
const {createApp}=await import('../src/app.mjs')
const {tools}=await import('../src/tools.mjs')

function network(t) {
  assert.equal(active,undefined,'network fixtures must run sequentially')
  const fixture={routes:[inputs[0]],queries:[],requests:[],unexpected:0,useAllLookup:false,
    resolve:query=>query.reply(),serve:call=>call.respond()}
  active=fixture
  t.after(()=>{
    active=undefined
    assert.equal(fixture.unexpected,0,'an unexpected network operation was blocked')
  })
  return fixture
}

function webTool() {
  const tool=tools.find(tool=>tool.id==='web.status')
  assert.ok(tool,'web.status native handler missing')
  assert.equal(tool.readOnly,true)
  return tool
}

async function protocol(t,compact) {
  const root=mkdtempSync(join(realpathSync(tmpdir()),'twin-web-test-'))
  let app
  t.after(async()=>{
    try { await app?.close() }
    finally { rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}) }
  })
  app=createApp({machine,stateDir:join(root,'state'),compact,startJobs:false})
  let id=0
  const request=(method,params)=>app.handle({jsonrpc:'2.0',id:++id,method,params})
  const hello=await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},
    clientInfo:{name:'web-fixture',version:'1'}})
  assert.ok(hello.result?.serverInfo?.name==='Twin '+machine,'web fixture was not initialized')
  await app.handle({jsonrpc:'2.0',method:'notifications/initialized'})
  return {
    call:(mode,args={})=>request('tools/call',{name:'capabilities.'+(compact?'define':mode),arguments:{
      ref,...(compact && {mode}),...(mode!=='describe' && {args}),
      ...(mode==='run' && {target:machine,operationId:'web-read-only'})}}),
    read:(reference,args={})=>request('tools/call',{
      name:'capabilities.'+(compact?'define':'read'),
      arguments:{ref:reference,...(compact && {mode:'read'}),args}
    }),
    configure(value) {
      const {revision,values}=app.settings.config.current()
      app.settings.config.save({revision,values:{...values,endpoint:value,
        providerRefs:{tunnel:privateMarker,oauth:privateMarker}},reviewRecovery:false})
    },
    current:()=>app.settings.config.current(),
    close:()=>app.close()
  }
}

function rpcResult(reply,code) {
  assert.ok(!hasPrivate(JSON.stringify(reply)),'web reply exposed provider, route, address or response details')
  const result=reply.result
  assert.ok(result && !!result.isError===!!code,'unexpected web RPC status')
  assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent)
  if (code) assert.ok(result.structuredContent.code===code,'expected a '+code+' web refusal')
  return result.structuredContent
}

function status(value,statusCode,protocol) {
  assert.ok(value && Object.keys(value).sort().join(',')==='elapsedMs,statusCode,tls' &&
    value.statusCode===statusCode && value.tls===protocol && Number.isSafeInteger(value.elapsedMs) && value.elapsedMs>=0,
    'unexpected web response metadata')
}

async function refused(pending,code) {
  await assert.rejects(pending,error=>{
    assert.ok(error?.code===code && error.message===code && !hasPrivate(JSON.stringify(error)),
      'expected a sanitized '+code+' refusal')
    return true
  })
}

const turn=()=>new Promise(resolve=>setImmediate(resolve))

for (const compact of [false,true]) {
  const profile=compact?'compact':'standard'
  test(`web.status returns only response metadata from saved HTTPS in the ${profile} profile`,async t=>{
    const fixture=network(t)
    webTool()
    const rpc=await protocol(t,compact)
    rpc.configure(endpoint)
    const saved=rpc.current()
    rpcResult(await rpc.call('run'),'WRITE_REQUIRED')
    for (const args of [{url:otherEndpoint},{endpoint:otherEndpoint},{headers:{Authorization:privateMarker}}]) {
      rpcResult(await rpc.call('read',args),'INVALID_INPUT')
    }
    assert.ok(fixture.queries.length===0 && fixture.requests.length===0,'invalid web requests caused network work')
    for (const [index,statusCode] of [200,302,401,403,405,599].entries()) {
      const protocol=index%2?'TLSv1.2':'TLSv1.3'
      fixture.useAllLookup=index%2===1
      fixture.serve=call=>call.respond({statusCode,protocol})
      status(rpcResult(await rpc.call('read')),statusCode,protocol)
      assert.ok(fixture.requests.at(-1).didPin && fixture.requests.at(-1).response.destroyed,
        'web status did not pin resolution or stop at the response headers')
      assert.ok(fixture.queries.length===index+1 && fixture.requests.length===index+1,'web status retried, resolved twice or followed a redirect')
    }
    assert.ok(rpc.current().revision===saved.revision,'web status changed the saved endpoint or provider settings')
    fixture.resolve=()=>{}
    const stale=rpc.call('read')
    await turn()
    assert.equal(fixture.queries.length,7,'stale-route fixture did not reach DNS')
    rpc.configure(otherEndpoint)
    fixture.routes=[inputs[1]]
    fixture.queries.at(-1).reply()
    rpcResult(await stale,'WEB_NOT_CONFIGURED')
    assert.equal(fixture.requests.length,6,'web status connected to the old endpoint after a settings change')
    fixture.resolve=query=>query.reply()
    fixture.serve=call=>call.respond({statusCode:204})
    status(rpcResult(await rpc.call('read')),204,'TLSv1.3')
    assert.ok(fixture.queries.length===8 && fixture.requests.length===7,'endpoint change caused extra network work')
  })
}

test('web.status never requests HTTPS for an unsupported endpoint or DNS result',async t=>{
  const fixture=network(t)
  const tool=webTool()
  for (const value of ['',undefined,'http://probe.example.org/','https://127.0.0.1/','https://[::1]/',
    'https://localhost/','https://probe.local/','https://localhost.localdomain/','https://probe.home.arpa/',
    'https://probe.example.org:8443/','https://user:pass@probe.example.org/','https://probe.example.org/?key=x',
    'https://probe.example.org/#fragment','https://probe.example.org/a/../b']) {
    await refused(tool.invoke({},{getWebEndpoint:()=>value}),'WEB_NOT_CONFIGURED')
  }
  assert.equal(fixture.queries.length,0,'unsupported endpoint reached DNS')
  const deniedAddresses=['0.0.0.0','10.0.0.1','100.64.0.1','127.0.0.1','168.63.129.16','169.254.169.254','172.16.0.1',
    '192.0.2.10','192.31.196.1','192.52.193.1','192.168.1.1','192.175.48.1','198.18.0.1','198.51.100.1','203.0.113.1','224.0.0.1','240.0.0.1',
    '255.255.255.255','::ffff:127.0.0.1','1.2.3.999']
  for (const responses of [[],[{address,family:6}],[record,null],[record,{address:'10.0.0.1',family:4}],
    ...deniedAddresses.map(address=>[{address,family:4}])]) {
    fixture.resolve=query=>query.reply(null,responses)
    await refused(tool.invoke({},context),'WEB_ADDRESS_UNAVAILABLE')
  }
  fixture.resolve=query=>query.reply(Object.assign(new Error(privateMarker),{code:'ENOTFOUND'}))
  await refused(tool.invoke({},context),'WEB_ADDRESS_UNAVAILABLE')
  fixture.resolve=query=>query.reply(Object.assign(new Error(privateMarker),{code:'ETIMEDOUT'}))
  await refused(tool.invoke({},context),'WEB_TIMEOUT')
  assert.equal(fixture.requests.length,0,'denied DNS answers reached HTTPS')
  fixture.resolve=query=>query.reply()
  status(await tool.invoke({},context),200,'TLSv1.3')
  assert.equal(fixture.requests.length,1)
})

test('web.status sanitizes HTTPS failures and releases the slot without retrying',async t=>{
  const fixture=network(t)
  const tool=webTool()
  for (const [serve,code] of [
    [call=>call.fail('ECONNREFUSED'),'WEB_REQUEST_FAILED'],
    [call=>call.fail('ERR_TLS_CERT_ALTNAME_INVALID'),'WEB_REQUEST_FAILED'],
    [call=>call.fail('ETIMEDOUT'),'WEB_TIMEOUT'],
    [call=>call.request.emit('close'),'WEB_REQUEST_FAILED'],
    [call=>call.fail('HPE_HEADER_OVERFLOW'),'WEB_INVALID_RESPONSE'],
    [call=>{
      let closed=false
      call.request.emit('upgrade',{}, {destroy:()=>{closed=true}})
      assert.ok(closed,'web status left an upgraded socket open')
    },'WEB_INVALID_RESPONSE'],
    [call=>call.respond({authorized:false}),'WEB_REQUEST_FAILED'],
    [call=>call.respond({protocol:'TLSv1.1'}),'WEB_INVALID_RESPONSE'],
    [call=>call.respond({statusCode:101}),'WEB_INVALID_RESPONSE'],
    [call=>call.respond({statusCode:600}),'WEB_INVALID_RESPONSE'],
    [call=>call.respond({statusCode:'200'}),'WEB_INVALID_RESPONSE']
  ]) {
    const before=fixture.requests.length
    fixture.serve=serve
    await refused(tool.invoke({},context),code)
    assert.equal(fixture.requests.length,before+1,'failed web check was retried')
    assert.ok(fixture.requests.at(-1).request.destroyed || fixture.requests.at(-1).response?.destroyed,
      'failed web check left the request open')
    fixture.serve=call=>call.respond()
    status(await tool.invoke({},context),200,'TLSv1.3')
  }
})

test('web.status deadline covers DNS and does not restart for HTTPS', {timeout:9000},async t=>{
  const fixture=network(t)
  const tool=webTool()
  fixture.resolve=()=>{}
  fixture.serve=()=>{}
  let lateAnswer
  t.after(()=>clearTimeout(lateAnswer))
  const started=performance.now()
  const first=refused(tool.invoke({},context),'WEB_TIMEOUT')
  const second=refused(tool.invoke({},context),'WEB_TIMEOUT')
  await turn()
  assert.equal(fixture.queries.length,2,'deadline fixture did not reach both DNS checks')
  lateAnswer=setTimeout(()=>fixture.queries[1].reply(),3200)
  await Promise.all([first,second])
  const elapsed=performance.now()-started
  assert.ok(elapsed>=4500 && elapsed<7500,'the two web checks did not honor one five-second deadline each')
  assert.ok(fixture.requests.length===1 && fixture.requests[0].request.destroyed,'timed-out web connection was not closed')
  const next=tool.invoke({},context)
  await turn()
  assert.equal(fixture.queries.length,3,'expired HTTPS connection did not release its slot')
  await refused(tool.invoke({},context),'WEB_BUSY')
  assert.equal(fixture.queries.length,3,'a timed-out but unresolved DNS lookup released its slot early')
  fixture.queries[0].reply()
  await turn()
  assert.equal(fixture.requests.length,1,'DNS callback after deadline opened a connection')
  fixture.serve=call=>call.respond()
  fixture.queries[2].reply()
  status(await next,200,'TLSv1.3')
})

test('web.status limits concurrent checks process-wide and isolates app shutdown', {timeout:4000},async t=>{
  const fixture=network(t)
  webTool()
  const left=await protocol(t,false), right=await protocol(t,true)
  left.configure(endpoint)
  right.configure(otherEndpoint)
  fixture.routes=inputs
  fixture.serve=()=>{}
  const first=left.call('read'), second=right.call('read')
  await turn()
  assert.ok(fixture.requests.length===2 && fixture.queries.length===2,'concurrency fixture did not reach both HTTPS requests')
  for (const [side,label] of [[left,'standard'],[right,'compact']]) {
    const info=rpcResult(await side.read('host.system.info'))
    assert.equal(info.machine,machine,label+' unrelated provider returned the wrong machine')
    assert.equal(typeof info.platform,'string',label+' unrelated provider did not complete')
  }
  assert.ok(fixture.requests.length===2 && fixture.queries.length===2,
    'unrelated provider reads changed the pending web requests')
  rpcResult(await right.call('read'),'WEB_BUSY')
  assert.ok(fixture.requests.length===2 && fixture.queries.length===2,'busy check reached the network')
  const leftRequest=fixture.requests.find(call=>call.route===inputs[0])
  const rightRequest=fixture.requests.find(call=>call.route===inputs[1])
  assert.ok(leftRequest && rightRequest,'fixtures did not use their own saved endpoints')
  await left.close()
  rpcResult(await first,'WEB_REQUEST_FAILED')
  assert.ok(leftRequest.request.destroyed && !rightRequest.request.destroyed,'closing one app disrupted the wrong web request')
  fixture.serve=call=>call.respond({statusCode:204})
  status(rpcResult(await right.call('read')),204,'TLSv1.3')
  rightRequest.respond({statusCode:405})
  status(rpcResult(await second),405,'TLSv1.3')
  assert.equal(fixture.requests.length,3,'web shutdown failed to release the slot cleanly')
})
