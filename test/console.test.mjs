import test from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { startConsole } from '../src/console.mjs'
import { createApp } from '../src/app.mjs'
import { Incidents } from '../src/incidents.mjs'

function temporaryState(t) {
  const root = mkdtempSync(join(tmpdir(),'twin-console-'))
  const stateDir = join(root,'state')
  const cleanups = []
  t.after(async()=>{
    try {
      for (const close of cleanups.reverse()) await close()
    } finally { rmSync(root,{recursive:true,force:true}) }
  })
  return {stateDir,cleanup:fn=>cleanups.push(fn)}
}

function client(url) {
  const {hostname,port,origin,hash} = new URL(url)
  assert.equal(hostname,'127.0.0.1')
  assert.ok(Number(port)>0)
  assert.ok(/^#token=[\w-]{43}$/.test(hash))
  const authorization = 'Bearer '+hash.slice(7)
  // Send raw paths. URL normalization would hide traversal tests.
  function send(path,body={},overrides={},method='POST') {
    const headers = {origin,authorization,'content-type':'application/json',...overrides}
    for (const key of Object.keys(headers)) if (headers[key] === null) delete headers[key]
    return new Promise((resolve,reject)=>{
      const req = request({hostname,port,path,method,headers,agent:false},res=>{
        res.setEncoding('utf8')
        let text = ''
        res.on('data',chunk=>{text+=chunk})
        res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}))
      })
      req.on('error',reject)
      req.end(method==='POST' ? typeof body==='string' ? body : JSON.stringify(body) : undefined)
    })
  }
  async function post(path,body) {
    const reply = await send(path,body)
    assert.equal(reply.status,200,reply.text)
    return JSON.parse(reply.text)
  }
  return {send,authorization,status:()=>post('/api/status',{}),action:body=>post('/api/action',body)}
}

async function fixture(t,machine='Atlas-7') {
  const {stateDir,cleanup} = temporaryState(t)
  const host = await startConsole({machine,stateDir})
  cleanup(host.close)
  return {...client(host.url),stateDir,machine,cleanup,close:host.close}
}

test('reject extra host configuration and relative state paths',async t=>{
  const {stateDir} = temporaryState(t)
  await assert.rejects(startConsole({machine:'Atlas-7',stateDir,host:'other.invalid'}),{code:'INVALID_CONFIG'})
  await assert.rejects(startConsole({machine:'Atlas-7',stateDir:'.'}),{code:'INVALID_CONFIG'})
})

test('scope every request to loopback, exact paths, authenticated same-origin JSON', async t=>{
  const {send,authorization} = await fixture(t)
  const path = '/api/status'
  for (const [status,...args] of [
    [403,path,{}, {host:'localhost'}],
    [403,path,{}, {origin:null}],
    [403,path,{}, {origin:'https://other.invalid'}],
    [401,path,{}, {authorization:null}],
    [401,path,{}, {authorization:'Bearer '+'x'.repeat(43)}],
    [401,path,{}, {authorization:[authorization,authorization]}],
    [415,path,{}, {'content-type':'text/plain'}],
    [400,path,'{'], [400,path,'[]'], [400,path,'null'], [400,path,{extra:1}],
    [413,path,' '.repeat(8192)],
    [405,path,{}, {},'GET'], [405,path,{}, {},'OPTIONS'],
    [404,'/icons.svg',{}, {},'GET'],[405,'/'],[404,'/api/status?x=1'],[404,'/api/run'],
    [404,'/../app.mjs',{}, {},'GET'],[404,'/%2e%2e/app.mjs',{}, {},'GET'],
    [404,'/console.js?x=1',{}, {},'GET'],
    [400,'/api/action',{action:'run',ref:'host.file.apply'}],
    [400,'/api/action',{action:'hold',operationId:'a',incidentId:'a',revision:0,target:'Borealis_2'}],
    [400,'/api/action',{action:'disable',id:'system.info',expectedRevision:'x',operationId:'!'}]
  ]) {
    const reply = await send(...args)
    assert.equal(reply.status,status,args[0])
    assert.equal(reply.headers['cache-control'],'no-store')
    assert.equal(reply.headers['access-control-allow-origin'],undefined)
    const error = JSON.parse(reply.text)
    assert.deepEqual(Object.keys(error),['error'])
    assert.match(error.error,/^[A-Z_]+$/)
  }
})

test('serve only packaged assets without authorization or embedded tokens',async t=>{
  const {send,authorization} = await fixture(t)
  for (const [path,name,type] of [['/','index.html','text/html'],['/console.js','console.js','text/javascript'],
      ['/style.css','style.css','text/css']]) {
    const reply = await send(path,{}, {authorization:null,origin:null},'GET')
    const packaged = readFileSync(new URL('../src/ui/'+name,import.meta.url),'utf8')
    assert.equal(reply.status,200)
    assert.equal(reply.text,packaged)
    assert.equal(reply.headers['cache-control'],'no-store')
    assert.match(reply.headers['content-security-policy'],/frame-ancestors 'none'/)
    assert.ok(!reply.text.includes(authorization.slice(7)))
    assert.ok(reply.headers['content-type'].startsWith(type))
  }
})

test('status and toggles share engine state, preserve revision checks and replay across restart',async t=>{
  const {status,action,send,machine,stateDir,close,authorization,cleanup} = await fixture(t,'Borealis_2')
  const app = createApp({machine,stateDir})
  cleanup(app.close)
  const initial = await status()
  assert.equal(initial.machine,machine)
  assert.deepEqual(initial.heart.evidence,{service:null,internet:null,peer:null})
  assert.ok(Number.isFinite(Date.parse(initial.updatedAt)))
  assert.ok(initial.memory.totalBytes>0 && initial.memory.availableBytes>=0 && initial.uptimeSeconds>=0)
  const tool = initial.tools.find(row=>row.id==='system.info')
  assert.deepEqual(Object.keys(tool).sort(),['conflict','description','enabled','handler','id','revision','title'])
  assert.equal(tool.enabled,true)
  const change = {action:'disable',id:tool.id,expectedRevision:tool.revision,operationId:'disable1'}
  assert.deepEqual(await action(change),{ok:true})
  assert.deepEqual(await action(change),{ok:true})
  await assert.rejects(app.dispatch('capabilities.read',{ref:'host.system.info'}),{code:'TOOL_DISABLED'})
  const disabled = await status()
  assert.equal(disabled.activity.filter(entry=>entry.detail===tool.id).length,1)
  const row = disabled.tools.find(x=>x.id===tool.id)
  assert.equal(row.enabled,false)
  assert.equal((await send('/api/action',{...change,operationId:'stale',action:'enable'})).status,409)
  assert.equal((await send('/api/action',{...change,expectedRevision:row.revision,action:'enable'})).status,409)
  assert.deepEqual(await action({...change,expectedRevision:row.revision,operationId:'enable1',action:'enable'}),{ok:true})
  await close()
  const next = await startConsole({machine,stateDir})
  cleanup(next.close)
  const restarted = client(next.url)
  assert.equal((await restarted.send('/api/status',{}, {authorization})).status,401)
  assert.deepEqual(await restarted.action(change),{ok:true})
  assert.equal((await restarted.status()).tools.find(x=>x.id===tool.id).enabled,true)
})

test('paginate actual IO definitions and protect engine controls',async t=>{
  const {status,send,machine,stateDir,cleanup} = await fixture(t)
  const app = createApp({machine,stateDir})
  cleanup(app.close)
  const baseline = await status()
  for (let n=0;n<51;n++) {
    await app.dispatch('capabilities.run',{ref:'host.catalog.create',target:machine,operationId:'new'+n,
      args:{id:'custom.item'+n,handler:'file.read',title:'Read',description:'Read a file',tags:['private-tag']}})
  }
  const {tools} = await status()
  assert.equal(tools.length,baseline.tools.length+51)
  assert.ok(tools.some(entry=>entry.id==='custom.item50'))
  assert.ok(tools.every(entry=>!entry.id.startsWith('catalog.') && !entry.id.startsWith('incident.')))
  assert.doesNotMatch(JSON.stringify(tools),/private-tag/)
  const {revision} = await app.dispatch('capabilities.describe',{ref:'host.catalog.disable'})
  const request = {action:'disable',id:'catalog.disable',operationId:'blocked',expectedRevision:revision}
  assert.equal((await send('/api/action',request)).status,403)
  assert.equal((await send('/api/action',{...request,target:'Atlas-7'})).status,400)
})

test('timeline and operator hold, release and assistance use real incident revisions',async t=>{
  const {status,action,send,machine,stateDir,cleanup} = await fixture(t)
  const incidents = new Incidents(join(stateDir,'incidents.sqlite'),machine)
  cleanup(()=>incidents.close())
  const event = incidents.observe({service:true,internet:false,peer:true})
  const observed = await status()
  assert.deepEqual(observed.heart,{...event,desktop:{status:'unconfigured'}})
  assert.deepEqual(incidents.current(),event,'desktop telemetry must not mutate incident history')
  assert.equal(observed.activity[0].at,event.observedAt)
  const decide = (action,{incidentId,revision})=>({action,incidentId,revision,operationId:action})
  const hold = decide('hold',event)
  assert.deepEqual(await action(hold),{ok:true})
  assert.deepEqual(await action(hold),{ok:true})
  assert.equal(incidents.current().held,true)
  assert.equal((await send('/api/action',{...decide('help',event),operationId:'stale'})).status,409)
  await action(decide('release',incidents.current()))
  assert.equal(incidents.current().held,false)
  await action(decide('help',incidents.current()))
  const result = await status()
  assert.equal(result.heart.requested,true)
  assert.equal(result.activity.length,4)
  assert.deepEqual(result.activity.map(row=>row.at),result.activity.map(row=>row.at).sort().reverse())
})

test('explicit CLI produces one usable loopback URL', {timeout:10000}, async t=>{
  const {stateDir,cleanup} = temporaryState(t)
  const child = spawn(process.execPath,[fileURLToPath(new URL('../src/console.mjs',import.meta.url)),
    '--machine','Atlas-7','--state',stateDir])
  const exited = once(child,'exit')
  cleanup(async()=>{child.kill(); await exited})
  let output = ''
  child.stdout.setEncoding('utf8').on('data',chunk=>{output+=chunk})
  await Promise.race([once(child.stdout,'data'),exited])
  assert.equal((await client(output.trim()).status()).machine,'Atlas-7')
  assert.equal(output.split('\n').length,2)
})

test('desktop-owned console exits cleanly on a lost parent pipe', {timeout:10000}, async t=>{
  const {stateDir,cleanup} = temporaryState(t)
  const child = spawn(process.execPath,[fileURLToPath(new URL('../src/console.mjs',import.meta.url)),
    '--machine','Atlas-7','--state',stateDir,'--parent-pipe'])
  const exited = once(child,'exit')
  cleanup(async()=>{child.kill(); await exited})
  let output = ''
  child.stdout.setEncoding('utf8').on('data',chunk=>{output+=chunk})
  await Promise.race([once(child.stdout,'data'),exited])
  assert.match(output,/^http:\/\/127\.0\.0\.1:/)
  const session = client(output.trim())
  assert.equal((await session.status()).machine,'Atlas-7')
  child.stdin.end()
  assert.deepEqual(await exited,[0,null])
  await assert.rejects(session.status(),{code:'ECONNREFUSED'})
})

test('portable settings persist without retargeting an incident or receipt', async t=>{
  const {status,action,send,machine,stateDir,close,cleanup}=await fixture(t,'North_73')
  const incidents=new Incidents(join(stateDir,'incidents.sqlite'),machine)
  cleanup(()=>incidents.close())
  const fresh=await status()
  const {incidentId,revision}=incidents.observe({service:true,internet:false,peer:true})
  await action({action:'hold',incidentId,revision,operationId:'hold-portable'})
  const tool=fresh.tools.find(row=>row.id==='system.info')
  const change={action:'disable',id:tool.id,expectedRevision:tool.revision,operationId:'portable-receipt'}
  await action(change)
  const app=createApp({machine,stateDir})
  cleanup(app.close)
  const receipt=()=>app.dispatch('capabilities.read',{ref:'host.operation.status',args:{operationId:change.operationId}})
  const recorded=await receipt()
  const {settings}=fresh
  const values={...settings.values,localName:'北のスタジオ',peerName:'Taller Cafe\u0301',peerId:'South_11',
    serverTitle:'連携 — MCP',localSide:'right',compact:true,searchLimit:9}
  const save=(revision,values)=>send('/api/settings',{revision,values})
  assert.equal((await send('/api/settings',{revision:0,values},{authorization:null})).status,401)
  for (const invalid of [{localName:'\u202eTwin'},{peerName:machine.toUpperCase()},{peerId:machine.toUpperCase()},
    {searchLimit:51},{localSide:'middle'},{target:'South_11'}]) {
    assert.equal((await save(settings.revision,{...values,...invalid})).status,400)
  }
  assert.deepEqual((await status()).settings,settings)
  assert.equal((await save(settings.revision,values)).status,200)
  const stale=await save(settings.revision,{...values,localName:'Stale draft'})
  assert.equal(stale.status,409)
  assert.equal(JSON.parse(stale.text).error,'STALE_REVISION')
  assert.deepEqual(await receipt(),recorded)
  assert.equal(recorded.target,machine)
  await close()
  const next=await startConsole({machine,stateDir})
  cleanup(next.close)
  const restarted=client(next.url)
  const statusAfter=await restarted.status()
  assert.equal(statusAfter.machine,machine)
  assert.equal(statusAfter.heart.incidentId,incidentId)
  assert.equal(statusAfter.heart.held,true)
  assert.deepEqual(statusAfter.settings,{revision:1,values:{...values,peerName:'Taller Café'},previous:settings.values})
  assert.deepEqual(await restarted.action(change),{ok:true})
  assert.deepEqual(await receipt(),recorded)
  assert.equal((await restarted.send('/api/settings',{revision:1,values:statusAfter.settings.previous})).status,200)
  assert.deepEqual((await restarted.status()).settings.values,settings.values)
})
