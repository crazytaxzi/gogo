import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createApp } from '../src/app.mjs'
import { tools } from '../src/tools.mjs'

const machine='Docker-Fixture'
const ref='host.docker.list'
const privateMarker='synthetic-private-docker-value'
const budget=1024
const bodyCap=4*1024*1024
const supported=['linux','win32'].includes(process.platform)
const wireBytes=reply=>Buffer.byteLength(JSON.stringify(reply)+'\n')
const body=value=>Buffer.from(JSON.stringify(value))

function container(index,state='running') {
  return {Id:index.toString(16).padStart(64,'0'),Names:[`/fixture-${index}-${'x'.repeat(36)}`,`/${privateMarker}`],
    State:state,Image:privateMarker,Command:privateMarker,Labels:{fixture:privateMarker},
    Mounts:[{Source:privateMarker}],Ports:[{IP:privateMarker}]}
}

// Both public HTTP entry points are replaced. The fake request never opens a socket.
function transport(t,serve) {
  const calls=[]
  t.mock.method(http,'get',()=>assert.fail('unexpected alternate HTTP entry point'))
  t.mock.method(http,'request',(options,onResponse)=>{
    const request=new EventEmitter()
    const call={options,request,ended:false}
    calls.push(call)
    request.on('error',()=>{})
    request.destroyed=false
    const signal=options?.signal
    const abort=()=>request.destroy(Object.assign(new Error(privateMarker),{name:'AbortError',code:'ABORT_ERR'}))
    signal?.addEventListener('abort',abort,{once:true})
    const detach=()=>signal?.removeEventListener('abort',abort)
    request.destroy=error=>{
      if (!request.destroyed) {
        request.destroyed=true
        detach()
        call.response?.destroy(error)
        if (error) queueMicrotask(()=>request.emit('error',error))
      }
      return request
    }
    request.end=()=>{
      assert.ok(!call.ended,'HTTP request ended more than once')
      call.ended=true
      queueMicrotask(()=>{
        if (signal?.aborted) abort()
        if (!request.destroyed) serve(call)
      })
      return request
    }
    call.fail=code=>request.destroy(Object.assign(new Error(privateMarker),{code}))
    call.respond=({statusCode=200,headers={},chunks=[],end=true,complete=true}={})=>{
      const response=new PassThrough()
      response.on('error',()=>{})
      response.once('close',detach)
      Object.assign(response,{statusCode,headers,complete:false})
      call.response=response
      onResponse(response)
      for (const chunk of chunks) {
        if (response.destroyed) break
        response.write(chunk)
      }
      if (end && !response.destroyed) {
        response.complete=complete
        response.end()
      }
      return response
    }
    return request
  })
  return calls
}

function dockerTool() {
  const docker=tools.find(tool=>tool.id==='docker.list')
  assert.ok(docker,'docker.list native handler missing')
  assert.equal(docker.readOnly,true)
  return docker
}

function endpoint(calls) {
  const socketPath=process.platform==='win32'?'\\\\.\\pipe\\docker_engine':'/var/run/docker.sock'
  for (const {options,ended} of calls) {
    assert.ok(ended && options?.socketPath===socketPath && options.path==='/containers/json?all=1' && options.method==='GET',
      'request must use the fixed local Docker endpoint and GET path')
    assert.ok(options.agent===false && options.hostname===undefined && options.host===undefined && options.port===undefined &&
      options.auth===undefined && options.headers?.Authorization===undefined && options.headers?.authorization===undefined,
      'Docker request must use an isolated local connection without credentials')
  }
}

async function refused(invoke,code) {
  await assert.rejects(invoke,error=>{
    assert.ok(error?.code===code && error.message===code && !JSON.stringify(error).includes(privateMarker),
      'expected a redacted '+code+' refusal')
    return true
  })
}

async function protocol(t,compact) {
  const root=mkdtempSync(join(realpathSync(tmpdir()),'twin-docker-test-'))
  let app
  t.after(async()=>{
    try { await app?.close() }
    finally { rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}) }
  })
  app=createApp({machine,stateDir:join(root,'state'),compact,startJobs:false})
  let id=0
  const request=(method,params)=>app.handle({jsonrpc:'2.0',id:++id,method,params})
  const hello=await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},
    clientInfo:{name:'docker-fixture',version:'1'}})
  assert.equal(hello.result?.protocolVersion,'2025-11-25')
  await app.handle({jsonrpc:'2.0',method:'notifications/initialized'})
  const invoke=(mode,args={},maxResponseBytes)=>request('tools/call',{
    name:'capabilities.'+(compact && mode!=='search'?'define':mode),
    arguments:mode==='search'?args:{ref,...(compact && {mode}),...(mode!=='describe' && {args}),
      ...(mode==='run' && {target:machine,operationId:'docker-read-only'}),...(maxResponseBytes && {maxResponseBytes})}
  })
  invoke.read=(reference,args={})=>request('tools/call',{
    name:'capabilities.'+(compact?'define':'read'),
    arguments:{ref:reference,...(compact && {mode:'read'}),args}
  })
  return invoke
}

function result(reply,code) {
  assert.ok(!JSON.stringify(reply).includes(privateMarker),'Docker payload was present in RPC output')
  const value=reply.result
  assert.ok(value && !!value.isError===!!code,'unexpected Docker RPC status')
  assert.deepEqual(JSON.parse(value.content[0].text),value.structuredContent)
  if (code) assert.equal(value.structuredContent.code,code)
  return value.structuredContent
}

for (const compact of [false,true]) {
  const profile=compact?'compact':'standard'
  test(`docker.list exposes budgeted, redacted local pages in the ${profile} profile`,{skip:!supported},async t=>{
    const states=['created','restarting','running','removing','paused','exited','dead']
    const rows=Array.from({length:28},(_,index)=>container(index+1,states[index%states.length]))
    const expected=rows.map(({Id,Names,State})=>({id:Id,name:Names[0].slice(1),state:State}))
    const payload=body(rows.toReversed())
    let deny=false
    const calls=transport(t,call=>call.respond(deny?{statusCode:403,chunks:[body(privateMarker)]}:
      {chunks:[payload.subarray(0,37),payload.subarray(37)]}))
    const docker=dockerTool()
    const call=await protocol(t,compact)
    const found=result(await call('search',{query:'docker'}))
    assert.ok(found.matches.some(item=>item.ref===ref && item.readOnly),'docker.list was not discoverable')
    const described=result(await call('describe'))
    assert.equal(described.handler,'docker.list')
    assert.equal(described.readOnly,true)
    assert.deepEqual(described.inputSchema,docker.inputSchema)
    assert.deepEqual(described.inputSchema,{
      type:'object',properties:{offset:{type:'integer',minimum:0,maximum:1_000_000,default:0},
        limit:{type:'integer',minimum:1,maximum:100,default:25}},required:[],additionalProperties:false
    })
    result(await call('run'),'WRITE_REQUIRED')
    for (const args of [{offset:-1},{offset:1_000_001},{offset:'0'},{limit:0},{limit:101},{limit:1.5},
      {socketPath:'/var/run/other.sock'},{host:'invalid.example'},{path:'/info'}]) {
      result(await call('read',args,budget),'INVALID_INPUT')
    }
    assert.equal(calls.length,0,'discovery or invalid arguments attempted HTTP')

    deny=true
    const denied=await call('read',{},budget)
    assert.ok(wireBytes(denied)<=budget,'Docker error frame exceeded the budget')
    result(denied,'ACCESS_DENIED')
    deny=false
    assert.deepEqual(result(await call('read')),{items:expected.slice(0,25),nextOffset:25})
    assert.deepEqual(result(await call('read',{offset:1_000_000,limit:1},budget)),{items:[],nextOffset:null})
    const items=[]
    let offset=0, pages=0
    do {
      assert.ok(pages++<rows.length,'Docker pagination failed to finish')
      const reply=await call('read',{offset,limit:100},budget)
      assert.ok(wireBytes(reply)<=budget,'full Docker RPC frame exceeded the budget')
      const page=result(reply)
      assert.ok(page.items.length>0,'Docker page must advance')
      const end=offset+page.items.length
      assert.deepEqual(page,{items:expected.slice(offset,end),nextOffset:end<expected.length?end:null})
      if (page.nextOffset!==null) {
        const next={items:expected.slice(offset,end+1),nextOffset:end+1<expected.length?end+1:null}
        const larger={...reply,result:{...reply.result,structuredContent:next,
          content:[{...reply.result.content[0],text:JSON.stringify(next)}]}}
        assert.ok(wireBytes(larger)>budget,'Docker response omitted a row that fit')
      }
      items.push(...page.items)
      offset=page.nextOffset
    } while (offset!==null)
    assert.ok(pages>1,'Docker fixture did not exercise budget continuations')
    assert.deepEqual(items,expected)
    assert.equal(calls.length,pages+3,'Docker reads retried or used the wrong number of snapshots')
    endpoint(calls)
  })
}

const turn=()=>new Promise(resolve=>setImmediate(resolve))

for (const compact of [false,true]) {
  const profile=compact?'compact':'standard'
  test(`a pending Docker outage leaves unrelated providers usable in the ${profile} profile`,
    {skip:!supported},async t=>{
      let held, healthy=false
      const calls=transport(t,call=>{
        if (healthy) call.respond({headers:{'content-length':'2'},chunks:[body([])]})
        else held=call
      })
      const call=await protocol(t,compact)
      const pending=call('read')
      await turn()
      assert.ok(held && calls.length===1,'Docker outage fixture did not hold one request')
      const info=result(await call.read('host.system.info'))
      assert.equal(info.machine,machine,'unrelated provider returned the wrong machine')
      assert.equal(typeof info.platform,'string','unrelated provider did not complete')
      assert.equal(calls.length,1,'unrelated provider read touched Docker transport')
      held.fail('ECONNREFUSED')
      result(await pending,'DOCKER_UNAVAILABLE')
      healthy=true
      assert.deepEqual(result(await call('read')),{items:[],nextOffset:null})
      assert.equal(calls.length,2,'Docker provider did not recover after the isolated outage')
      endpoint(calls)
    })
}

test('docker.list refuses transport failures and recovers without retrying',{skip:!supported},async t=>{
  let serve
  const calls=transport(t,call=>serve(call))
  const docker=dockerTool()
  for (const [fixture,code] of [
    [call=>call.fail('ENOENT'),'DOCKER_UNAVAILABLE'],
    [call=>call.fail('ECONNREFUSED'),'DOCKER_UNAVAILABLE'],
    [call=>call.fail('EACCES'),'ACCESS_DENIED'],
    [call=>call.fail('EPERM'),'ACCESS_DENIED'],
    [call=>call.fail('ECONNRESET'),'DOCKER_INVALID_RESPONSE'],
    [call=>call.fail('ETIMEDOUT'),'DOCKER_TIMEOUT'],
    [call=>call.respond({statusCode:401,chunks:[body(privateMarker)]}),'ACCESS_DENIED'],
    [call=>call.respond({statusCode:403,chunks:[body(privateMarker)]}),'ACCESS_DENIED'],
    [call=>call.respond({statusCode:302,headers:{location:`http://invalid.example/${privateMarker}`}}),'DOCKER_INVALID_RESPONSE'],
    [call=>call.respond({statusCode:500,chunks:[body(privateMarker)]}),'DOCKER_INVALID_RESPONSE'],
    [call=>call.respond({headers:{'content-length':String(bodyCap+1)},end:false}),'DOCKER_INVALID_RESPONSE'],
    [call=>call.respond({headers:{'content-length':'3'},chunks:[body([])]}),'DOCKER_INVALID_RESPONSE'],
    [call=>call.respond({chunks:[body([])],complete:false}),'DOCKER_INVALID_RESPONSE']
  ]) {
    serve=fixture
    const count=calls.length
    await refused(()=>docker.invoke({}),code)
    assert.equal(calls.length,count+1,'Docker transport failure caused a retry or redirect')
    serve=call=>call.respond({headers:{'content-length':'2'},chunks:[body([])]})
    assert.deepEqual(await docker.invoke({limit:1}),{items:[],nextOffset:null})
  }
  endpoint(calls)
})

test('docker.list settles when the request closes before any response',{skip:!supported},async t=>{
  let healthy=false
  const calls=transport(t,call=>{
    if (healthy) call.respond({chunks:[body([])]})
    else call.request.emit('close')
  })
  const docker=dockerTool()
  let deadline
  try {
    await Promise.race([refused(()=>docker.invoke({}),'DOCKER_INVALID_RESPONSE'),new Promise((_,reject)=>{
      deadline=setTimeout(()=>reject(new Error('Docker request close did not settle promptly')),1000)
    })])
  } finally { clearTimeout(deadline) }
  assert.equal(calls.length,1,'premature Docker request close caused a retry')
  healthy=true
  assert.deepEqual(await docker.invoke({}),{items:[],nextOffset:null})
  endpoint(calls)
})

test('docker.list rejects malformed bodies and stops oversized streams',{skip:!supported},async t=>{
  const row=container(1)
  const badUtf8=body([{...row,Image:'bad-utf8-fixture'}])
  badUtf8[badUtf8.indexOf('bad-utf8-fixture')]=0xff
  const duplicate={...row,Names:['/other']}
  let chunks
  let end=true
  const calls=transport(t,call=>{
    if (end) return call.respond({chunks})
    const [first,second,third]=chunks
    const response=call.respond({chunks:[first],end:false})
    setImmediate(()=>{
      if (response.destroyed) return
      response.write(second)
      setImmediate(()=>{if (!response.destroyed) response.write(third)})
    })
  })
  const docker=dockerTool()
  for (const malformed of [
    Buffer.alloc(0),Buffer.from('['),badUtf8,body({items:[row]}),body([row,duplicate]),
    ...[null,{...container(2),Id:'a'.repeat(63)},{...container(2),Id:'F'.repeat(64)},
      {...container(2),Names:[]},{...container(2),Names:'/not-an-array'},{...container(2),Names:['no-slash']},
      {...container(2),Names:['/nested/name']},{...container(2),Names:['/bad\nname']},
      {...container(2),State:'Running'},{...container(2),State:privateMarker}].map(entry=>body([row,entry]))
  ]) {
    chunks=[malformed]
    await refused(()=>docker.invoke({limit:1}),'DOCKER_INVALID_RESPONSE')
  }
  // Valid JSON text followed by JSON whitespace crosses the cap without ending the stream.
  chunks=[Buffer.from('[]'),Buffer.alloc(bodyCap/2,32),Buffer.alloc(bodyCap/2,32)]
  end=false
  await refused(()=>docker.invoke({}),'DOCKER_INVALID_RESPONSE')
  assert.ok(calls.at(-1).response.destroyed || calls.at(-1).request.destroyed,'oversized Docker response was left open')
  chunks=[body([row])]
  end=true
  assert.deepEqual(await docker.invoke({}),{items:[{id:row.Id,name:row.Names[0].slice(1),state:row.State}],nextOffset:null})
  endpoint(calls)
})

test('docker.list deadline holds while an active response drips data',{skip:!supported,timeout:9000},async t=>{
  let healthy=false
  let heartbeat, stop, drips=0
  const calls=transport(t,call=>{
    if (healthy) return call.respond({chunks:[body([])]})
    const response=call.respond({chunks:[Buffer.from('[')],end:false})
    heartbeat=setInterval(()=>{
      if (response.destroyed) return
      drips++
      response.write(' ')
    },50)
    // Keep the test finite even if the production request has no deadline.
    stop=setTimeout(()=>{
      if (response.destroyed) return
      response.complete=true
      response.end(']')
    },7500)
    response.once('close',()=>{clearInterval(heartbeat);clearTimeout(stop)})
  })
  t.after(()=>{clearInterval(heartbeat);clearTimeout(stop)})
  const docker=dockerTool()
  await refused(()=>docker.invoke({}),'DOCKER_TIMEOUT')
  assert.ok(drips>0,'deadline fixture did not send data during the request')
  assert.equal(calls.length,1,'timed-out Docker request was retried')
  assert.ok(calls[0].response.destroyed || calls[0].request.destroyed,'timed-out Docker response was left open')
  healthy=true
  assert.deepEqual(await docker.invoke({}),{items:[],nextOffset:null})
  assert.equal(calls.length,2)
  endpoint(calls)
})
