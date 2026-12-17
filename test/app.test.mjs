import test from 'node:test'
import dns from 'node:dns'
import https from 'node:https'
import assert from 'node:assert/strict'
import fs, { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, linkSync, chmodSync, statSync, renameSync, copyFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createApp } from '../src/app.mjs'
import { tools } from '../src/tools.mjs'
import { DatabaseSync } from 'node:sqlite'
import { Catalog } from '../src/catalog.mjs'
import { Incidents } from '../src/incidents.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'twin-app-'))
  const stateDir = join(root,'state')
  mkdirSync(stateDir,{mode:0o700})
  const apps = []
  t.after(() => {
    for (const app of apps) app.close()
    rmSync(root, { recursive: true, force: true })
  })
  function open(machine = 'Atlas-7', compact = false) {
    const app = createApp({machine, stateDir, compact})
    apps.push(app)
    return app.dispatch
  }
  const close = () => apps.at(-1).close()
  return {stateDir, open, close, restart() { close(); return open() }}
}

const read = (dispatch, id, args = {}) => dispatch('capabilities.read', {ref:'host.'+id, args})
const run = (dispatch, id, args, operationId, target='Atlas-7') =>
  dispatch('capabilities.run', {ref:'host.'+id, args, operationId, target})
const describe = (dispatch,id) => dispatch('capabilities.describe',{ref:'host.'+id})
test('busy file before staging is a durable refusal and leaves a fresh request eligible',async t=>{
  const {stateDir,open,restart}=fixture(t)
  const path=join(stateDir,'fixture.txt')
  writeFileSync(path,'before')
  let dispatch=open()
  const expectedSha256=(await read(dispatch,'file.hash',{path})).sha256
  const args={path,expectedSha256,content:'after'}
  const stage=id=>run(dispatch,'file.stage',args,id)
  const original=fs.openSync
  const locked=t.mock.method(fs,'openSync',function(name,...rest) {
    if (name===path) throw Object.assign(new Error('locked'),{code:'EBUSY'})
    return original.call(this,name,...rest)
  })
  try { await assert.rejects(stage('blocked'),{code:'EBUSY'}) }
  finally { locked.mock.restore() }
  dispatch=restart()
  await assert.rejects(stage('blocked'),{code:'EBUSY'})
  assert.equal((await read(dispatch,'operation.status',{operationId:'blocked'})).declined,'EBUSY')
  assert.deepEqual(readdirSync(stateDir).filter(name=>name.startsWith('.twin-')),[])
  const {stageId}=await stage('fresh')
  await run(dispatch,'file.discard',{path,stageId},'cleanup')
  assert.equal(readFileSync(path,'utf8'),'before')
})

test('busy error after creating the stage cannot finalize a preflight refusal',async t=>{
  const {stateDir,open}=fixture(t)
  const path=join(stateDir,'fixture.txt')
  writeFileSync(path,'before')
  const dispatch=open()
  const expectedSha256=(await read(dispatch,'file.hash',{path})).sha256
  const args={path,expectedSha256,content:'after'}
  const original=fs.mkdirSync
  let created=false
  const fault=t.mock.method(fs,'mkdirSync',function(name,...rest) {
    const result=original.call(this,name,...rest)
    if (String(name).includes('.twin-')) {
      created=true
      throw Object.assign(new Error('busy after effect'),{code:'EBUSY'})
    }
    return result
  })
  try { await assert.rejects(run(dispatch,'file.stage',args,'partial'),{code:'OPERATION_UNKNOWN'}) }
  finally { fault.mock.restore() }
  assert.equal(created,true)
  assert.equal(readdirSync(stateDir).filter(name=>name.startsWith('.twin-')).length,1)
  assert.equal(readFileSync(path,'utf8'),'before')
})

const definition = {id:'custom.info', handler:'system.info', title:'Inspect', description:'Inspect local system'}

for (const compact of [false,true]) test('handler readiness precedes ranked search limits, compact='+compact,async t=>{
  const {stateDir,open}=fixture(t)
  const dispatch=open('Atlas-7',compact)
  const call=(mode,id,args)=>dispatch(compact?'capabilities.define':'capabilities.'+mode,
    {ref:'host.'+id,...compact && {mode},...args && {args}})
  const search=async(offset=0)=>(await dispatch('capabilities.search',{query:'readinessprobe',limit:2,offset}))
    .matches.map(match=>match.ref)
  const tool=tools.find(tool=>tool.id==='system.info')
  const handlers=(await call('read','catalog.list',{limit:50})).items.map(row=>row.handler)
  const catalog=new Catalog(join(stateDir,'catalog.sqlite'),'Atlas-7',handlers)
  const peer=new Catalog(':memory:','Borealis_2',handlers)
  try {
    const alias={...definition,title:'readinessprobe',inputSchema:tool.inputSchema}
    for (let i=0;i<101;i++) catalog.put({...alias,id:'probe.a'+i})
    for (const id of ['probe.z1','probe.z2']) catalog.put({...alias,id,handler:'file.hash',
      inputSchema:catalog.get('file.hash').inputSchema})
    const disabled=catalog.put({...alias,id:'probe.disabled'})
    catalog.setEnabled(disabled.id,false,disabled.revision)
    catalog.put({...alias,id:'probe.conflict'})
    peer.put({...alias,id:'probe.conflict',description:'Independent definition'})
    catalog.merge(peer.exportChanges())
    const before=catalog.exportChanges()
    const native=await call('describe',tool.id)
    const owner=await call('describe','probe.a0')
    const ranked=['host.probe.a0','host.probe.a1']
    assert.deepEqual(await search(),ranked)
    let reason='WINDOWS_REQUIRED'
    tool.unavailable=()=>reason
    t.mock.method(tool,'invoke',async()=>{ throw Object.assign(new Error(reason),{code:reason}) })
    assert.deepEqual(await search(),['host.probe.z1','host.probe.z2'])
    assert.deepEqual(await search(1),['host.probe.z2'])
    assert.deepEqual(await call('describe',tool.id),{...native,available:false,reason})
    reason='WINDOWS_PROVIDER_REQUIRED'
    assert.deepEqual(await call('describe','probe.a0'),{...owner,available:false,reason})
    await assert.rejects(call('read','probe.a0'),{code:reason})
    for (const mode of ['describe','read']) {
      await assert.rejects(call(mode,disabled.id),{code:'TOOL_DISABLED'})
      await assert.rejects(call(mode,'probe.conflict'),{code:'CONFLICT'})
    }
    assert.deepEqual(catalog.exportChanges(),before)
    reason=undefined
    assert.deepEqual(await search(),ranked)
    assert.deepEqual(await call('describe','probe.a0'),owner)
  } finally {
    delete tool.unavailable
    peer.close()
    catalog.close()
  }
})

for (const compact of [false,true]) test('web.status and aliases use live local settings, compact='+compact,async t=>{
  const offline=()=>{ throw new Error('discovery must stay offline') }
  const lookup=t.mock.method(dns,'lookup',offline)
  const request=t.mock.method(https,'request',offline)
  const first={machine:'Atlas-7',stateDir:fixture(t).stateDir,compact,startJobs:false}
  const app=createApp(first), editor=createApp(first)
  const other=createApp({...first,machine:'Borealis_2',stateDir:fixture(t).stateDir})
  const handler='web.status', alias='fixture.endpoint'
  const call=(instance,mode,id,fields={})=>instance.dispatch(compact?'capabilities.define':'capabilities.'+mode,
    {ref:'host.'+id,...compact && {mode},...fields})
  function endpoint(instance,endpoint) {
    const {revision,values}=instance.settings.config.current()
    instance.settings.config.save({revision,values:{...values,endpoint},reviewRecovery:false})
  }
  async function verify(instance,id,ready) {
    const row=await call(instance,'describe',id)
    assert.equal(row.handler,handler)
    assert.equal(row.readOnly,true)
    assert.equal(row.available,ready?undefined:false)
    assert.equal(row.reason,ready?undefined:'WEB_NOT_CONFIGURED')
    const search=await instance.dispatch('capabilities.search',{query:id,limit:50})
    assert.equal(search.matches.some(match=>match.ref===row.ref),ready)
    assert.doesNotMatch(JSON.stringify([row,search]),/example\.org|fixture-token/)
    return row.revision
  }
  try {
    await call(app,'run','catalog.create',{target:first.machine,operationId:'alias',
      args:{id:alias,handler,title:'Fixture endpoint',description:'Read local status'}})
    const revision=await verify(app,alias,false)
    await verify(app,handler,false)
    await assert.rejects(call(app,'read',alias),{code:'WEB_NOT_CONFIGURED'})
    endpoint(editor,'https://www.example.org:8443/fixture-token')
    await verify(app,alias,false)
    const local='https://www.example.org/fixture-token', second='https://www.example.org/second'
    endpoint(editor,local)
    assert.equal(await verify(app,alias,true),revision)
    await verify(app,handler,true)
    await verify(other,handler,false)
    endpoint(other,second)
    await verify(other,handler,true)

    // Observe only the context. Never launch the network provider in this test.
    const contexts=[]
    const response={statusCode:204,tls:'TLSv1.3',elapsedMs:1}
    t.mock.method(tools.find(tool=>tool.id===handler),'invoke',async(args,context)=>{
      assert.deepEqual(args,{})
      contexts.push({endpoint:context.getWebEndpoint(),signal:context.signal})
      return response
    })
    assert.deepEqual(await call(app,'read',alias),response)
    assert.deepEqual(await call(other,'read',handler),response)
    assert.deepEqual(await app.toolbox.test({id:alias,expectedRevision:revision}),{result:response})
    assert.deepEqual(contexts.map(row=>row.endpoint),[local,second,local])
    endpoint(editor,'')
    assert.equal(await verify(app,alias,false),revision)
    await verify(app,handler,false)
    await verify(other,handler,true)
    await app.close()
    assert.equal(contexts[0].signal.aborted,true)
    assert.equal(contexts[1].signal.aborted,false)
    assert.equal(lookup.mock.callCount(),0)
    assert.equal(request.mock.callCount(),0)
  } finally {
    await Promise.all([app.close(),editor.close(),other.close()])
  }
})

for (const compact of [false,true]) test('desktop availability stays local and fresh, compact='+compact, async t => {
  const {stateDir}=fixture(t)
  let sample={status:'ready',ageMs:62,session:99,user:'private'}
  const app=createApp({machine:'Atlas-7',stateDir,compact,desktopStatus:async()=>{
    if(sample instanceof Error) throw sample
    return sample
  }})
  try {
    const call=ref=>app.dispatch(compact?'capabilities.define':'capabilities.read',
      {ref,...compact && {mode:'read'}})
    const status=async()=>(await call('host.mcp.heart')).desktop
    assert.deepEqual(await status(),{status:'ready',ageMs:62})
    for (const bad of [{status:'ready',ageMs:3000},{status:'ready',ageMs:-2},
      {status:'ready'},null,{status:'other'},new Error('offline')]) {
      sample=bad
      assert.deepEqual(await status(),{status:'unknown'})
    }
    sample={status:'waiting',session:9}
    assert.deepEqual(await status(),{status:'waiting'})
    assert.equal((await call('host.system.info')).machine,'Atlas-7')
    await assert.rejects(call('remote.mcp.heart'),{code:'PEER_UNAVAILABLE'})
  } finally {app.close()}
})

test('local worker without a session channel makes no readiness claim',async t=>{
  const {open}=fixture(t)
  assert.deepEqual((await read(open(),'mcp.heart')).desktop,{status:'unconfigured'})
})

for (const compact of [false,true]) test('real stdio session, compact='+compact, t => {
  const {stateDir} = fixture(t)
  const machine = compact ? 'Borealis_2' : 'Atlas-7'
  const request = (id,method,params={}) => ({id,jsonrpc:'2.0',method,params})
  const input = [
    request(1, 'initialize', {protocolVersion:'2025-11-25',clientInfo:{name:'integration',version:'1'},capabilities:{}}),
    {jsonrpc:'2.0',method:'notifications/initialized'},
    request(2, 'tools/list'),
    request(3, 'tools/call', {name:compact?'capabilities.define':'capabilities.read',
      arguments:{ref:'host.system.info', ...compact && {mode:'read'}}}),
    request(4,'ping')
  ].map(JSON.stringify).join('\n')
  const result = spawnSync(process.execPath,[fileURLToPath(new URL('../src/main.mjs',import.meta.url)),
    '--machine',machine,'--state',stateDir,...compact?['--compact']:[]],
    {encoding:'utf8',timeout:10000,input:'{\n'+'x'.repeat(2**23+1)+'\n'+input+'\n'})
  assert.equal(result.status,0,result.stderr)
  const responses = result.stdout.trim().split('\n').map(line=>JSON.parse(line))
  assert.deepEqual(responses.map(r=>r.id), [null,null,1,2,3,4])
  assert.equal(responses[0].error.code,-32700)
  assert.ok(responses[1].error)
  assert.match(responses[2].result.serverInfo.name,new RegExp(machine))
  assert.equal(responses[3].result.tools.length,compact?2:4)
  const info = responses[4].result.structuredContent
  assert.equal(info.machine,machine)
  assert.equal(info.platform,process.platform)
  assert.deepEqual(responses[5].result,{})
})

test('reject redirection, missing authority, private handler aliases and unknown fields', async t => {
  const {open} = fixture(t)
  const call = open()
  assert.throws(()=>open('Borealis_2'), {code:'MACHINE_MISMATCH'})
  await assert.rejects(call('capabilities.read',{ref:'remote.system.info'}), {code:'PEER_UNAVAILABLE'})
  await assert.rejects(read(call,'catalog.create',definition),{code:'READ_ONLY_REQUIRED'})
  await assert.rejects(run(call,'system.info',{},'read'),{code:'WRITE_REQUIRED'})
  await assert.rejects(run(call,'catalog.create',definition,'id','Borealis_2'),{code:'TARGET_MISMATCH'})
  await assert.rejects(run(call,'catalog.create',definition,undefined),{code:'INVALID_INPUT'})
  await assert.rejects(run(call,'catalog.create',{...definition,extra:1},'bad'),{code:'INVALID_INPUT'})
  await assert.rejects(run(call,'catalog.create',{...definition,handler:'catalog.delete'},'alias'))
  await assert.rejects(run(call,'catalog.delete',{id:'mcp.heart',expectedRevision:(await describe(call,'mcp.heart')).revision},'heart'))
  await assert.rejects(describe(call,definition.id), {code:'TOOL_NOT_FOUND'})
  await assert.rejects(read(call,'mcp.heart',{extra:1}),{code:'INVALID_INPUT'})
  await assert.rejects(call('capabilities.read',{ref:'host.system.info',extra:true}),{code:'INVALID_INPUT'})
  assert.equal((await read(call,'mcp.heart')).state,'SUSPECT')
})

test('catalog changes survive restart, replay and tombstones', async t => {
  const {open,restart} = fixture(t)
  let call = open()
  const created = await run(call,'catalog.create',definition,'create')
  assert.deepEqual(await run(call,'catalog.create',definition,'create'),created)
  await assert.rejects(run(call,'catalog.create',{...definition,title:'New'},'create'),{code:'OPERATION_CONFLICT'})
  assert.equal((await read(call,definition.id)).platform,process.platform)
  const edited = await run(call,'catalog.edit',{...definition,title:'Updated',expectedRevision:created.revision},'edit')
  assert.equal((await describe(call,definition.id)).title,'Updated')
  const disabled = await run(call,'catalog.disable',{id:definition.id,expectedRevision:edited.revision},'disable')
  call = restart()
  assert.deepEqual(await run(call,'catalog.create',definition,'create'),created)
  await assert.rejects(read(call,definition.id),{code:'TOOL_DISABLED'})
  const {matches} = await call('capabilities.search',{query:'info'})
  assert.ok(matches.length > 0 && matches.length <= 3)
  assert.ok(matches.every(x=>x.ref!=='host.'+definition.id))
  const page = await read(call,'catalog.list',{limit:1})
  assert.equal(page.items.length,1)
  assert.equal(page.nextOffset,1)
  const enabled = await run(call,'catalog.enable',{id:definition.id,expectedRevision:disabled.revision},'enable')
  assert.equal(enabled.enabled,true)
  const builtin = await describe(call,'file.hash')
  await run(call,'catalog.delete',{id:'file.hash',expectedRevision:builtin.revision},'delete')
  call = restart()
  await assert.rejects(describe(call,'file.hash'),{code:'TOOL_NOT_FOUND'})
})

test('staging replay does not repeat the effect or disclose private receipt data', async t => {
  const {open,restart,stateDir} = fixture(t)
  let call = open()
  const path = join(stateDir,'target.txt')
  writeFileSync(path,'before')
  const expectedSha256 = (await read(call,'file.hash',{path})).sha256
  const args = {path,content:'private-content',expectedSha256}
  const staged = await run(call,'file.stage',args,'stage')
  const editor = createApp({machine:'Atlas-7',stateDir})
  try {
    const {revision,values}=editor.settings.current()
    editor.settings.save({revision,values:{...values,localName:'作業室',peerName:'Atlas-8',localSide:'right'}})
  } finally {editor.close()}
  call = restart()
  await assert.rejects(run(call,'file.stage',args,'stage','作業室'),{code:'INVALID_INPUT'})
  const replay = await run(call,'file.stage',args,'stage')
  assert.equal(replay.stageId,staged.stageId)
  assert.equal(replay.previewRetained,false)
  assert.doesNotMatch(JSON.stringify(replay),/private-content|before/)
  const status = await read(call,'operation.status',{operationId:'stage'})
  assert.equal(status.state,'COMPLETED')
  assert.equal(status.tool,'file.stage')
  assert.equal(status.result,undefined)
  assert.equal(status.args,undefined)
  assert.doesNotMatch(JSON.stringify(status),/private-content|target.txt/)
  const apply = {path,stageId:staged.stageId,expectedSha256,sha256:staged.sha256}
  const result = await run(call,'file.apply',apply,'apply')
  assert.equal(readFileSync(path,'utf8'),args.content)
  assert.deepEqual(await run(restart(),'file.apply',apply,'apply'),result)
})

test('incident decision requires an active incident and a current revision',async t=>{
  const {open,stateDir} = fixture(t)
  const call = open()
  const decide = {incidentId:'not-an-incident',revision:1,decision:'hold'}
  await assert.rejects(run(call,'incident.decide',decide,'bad-hold'))
  const incidents = new Incidents(join(stateDir,'incidents.sqlite'),'Atlas-7')
  try {
    const {incidentId,revision} = incidents.observe({service:true,internet:false,peer:true})
    const args = {incidentId,revision,decision:'hold'}
    const held = await run(call,'incident.decide',args,'hold')
    assert.equal(held.state,'OPERATOR_HOLD')
    await assert.rejects(run(call,'incident.decide',{...args,decision:'help'},'stale'),{code:'STALE_DECISION'})
    assert.equal(incidents.current().state,'OPERATOR_HOLD')
  } finally { incidents.close() }
})

test('compact writes must name the owner, and explicit replay preserves refusals',async t=>{
  const {open,stateDir} = fixture(t)
  const call = open('Borealis_2',true)
  const define = args => call('capabilities.define',args)
  const request = {ref:'host.catalog.create',mode:'run',operationId:'create',args:definition}
  await assert.rejects(define(request),{code:'INVALID_INPUT'})
  await assert.rejects(define({...request,target:'Atlas-7'}),{code:'TARGET_MISMATCH'})
  await assert.rejects(define({...request,ref:'remote.catalog.create',target:'Atlas-7'}),{code:'PEER_UNAVAILABLE'})
  await assert.rejects(define({ref:'host.catalog.create',mode:'read',args:definition}),{code:'READ_ONLY_REQUIRED'})
  assert.equal((await define({ref:'host.catalog.create'})).readOnly,false)
  const written = await define({...request,target:'Borealis_2'})
  assert.equal(written.id,definition.id)
  const stale = {...request,target:'Borealis_2',operationId:'duplicate'}
  for (let i=0;i<2;i++) await assert.rejects(define(stale),{code:'STALE_REVISION'})
  const status = await define({ref:'host.operation.status',mode:'read',args:{operationId:'duplicate'}})
  assert.equal(status.declined,'STALE_REVISION')
  assert.equal((await define({ref:'host.custom.info',mode:'read'})).machine,'Borealis_2')
  await assert.rejects(define({ref:'host.file.read',mode:'read',
    args:{path:join(stateDir,'operations.sqlite')}}),{code:'PROTECTED_STATE'})
})

test('configuration is strict and state databases cannot be redirected',t=>{
  const {stateDir} = fixture(t)
  for (const options of [{stateDir:'.'},{machine:'Invalid/id'},{compact:'true'},{extra:true}])
    assert.throws(()=>createApp({machine:'Atlas-7',stateDir,...options}),{code:'INVALID_CONFIG'})
  const other = join(stateDir,'unrelated')
  writeFileSync(other,'unrelated')
  linkSync(other,join(stateDir,'catalog.sqlite'))
  assert.throws(()=>createApp({machine:'Atlas-7',stateDir}),{code:'UNSAFE_STATE'})
  assert.equal(readFileSync(other,'utf8'),'unrelated')
})

test('existing public POSIX directories are rejected without changing permissions',
  {skip:!process.getuid},t=>{
    const {stateDir,open} = fixture(t)
    chmodSync(stateDir,0o755)
    assert.throws(()=>open(),{code:'UNSAFE_STATE'})
    assert.equal(statSync(stateDir).mode & 0o777,0o755)
  })

for (const name of ['operations','incidents','catalog','continuity']) {
  for (const loss of ['absent','empty','replacement']) {
    test(name+' storage '+loss+' blocks startup without repairs',async t=>{
      const {open,stateDir,close} = fixture(t)
      const dispatch = open()
      const path = join(stateDir,'input')
      writeFileSync(path,'original')
      const {sha256} = await read(dispatch,'file.hash',{path})
      await run(dispatch,'file.stage',{path,content:'candidate',expectedSha256:sha256},'once')
      const file = join(stateDir,name+'.sqlite')
      const other = join(stateDir,'other')
      const second = createApp({machine:'Atlas-7',stateDir:other})
      second.close()
      // Close before moving any SQLite file. No retained WAL or live test handles.
      const sealed = join(stateDir,'prior')
      close()
      renameSync(file,sealed)
      if (loss==='empty') writeFileSync(file,'')
      if (loss==='replacement') copyFileSync(join(other,name+'.sqlite'),file)
      const before = existsSync(file)?readFileSync(file):null
      assert.throws(()=>open(),{code:'STATE_DISCONTINUITY'})
      assert.deepEqual(existsSync(file)?readFileSync(file):null,before)
    })
  }
}

test('receipt replay uses original revision even after disable, enable and delete',async t=>{
  const {open,stateDir,restart} = fixture(t)
  let dispatch = open()
  const path = join(stateDir,'file')
  writeFileSync(path,'original')
  const {sha256} = await read(dispatch,'file.hash',{path})
  const args = {path,expectedSha256:sha256,content:'replacement'}
  const first = await run(dispatch,'file.stage',args,'once')
  let row = await describe(dispatch,'file.stage')
  for (const action of ['disable','enable','delete']) {
    row = await run(dispatch,'catalog.'+action,{id:'file.stage',expectedRevision:row.revision},action)
    dispatch = restart()
    const replay = await run(dispatch,'file.stage',args,'once')
    assert.equal(replay.stageId,first.stageId)
    assert.equal(replay.previewRetained,false)
    await assert.rejects(run(dispatch,'file.stage',{...args,content:'different'},'once'),{code:'OPERATION_CONFLICT'})
    await assert.rejects(run(dispatch,'file.apply',args,'once'),{code:'OPERATION_CONFLICT'})
    await assert.rejects(run(dispatch,'file.stage',args,'once','Borealis_2'),{code:'TARGET_MISMATCH'})
  }
})

test('state aliases created after startup cannot expose protected files',async t=>{
  const {open,stateDir} = fixture(t)
  const dispatch = open()
  for (const name of ['operations.sqlite','catalog.sqlite','incidents.sqlite','continuity.sqlite']) {
    const path = join(stateDir,'other-'+name)
    linkSync(join(stateDir,name),path)
    await assert.rejects(read(dispatch,'file.read',{path}),{code:'PROTECTED_STATE'})
    await assert.rejects(read(dispatch,'file.hash',{path}),{code:'PROTECTED_STATE'})
  }
})

test('four concurrent processes initialize the same directory once',async t=>{
  const {open,stateDir} = fixture(t)
  const script = `
    import {createApp} from '${new URL('../src/app.mjs',import.meta.url).href}'
    const app = createApp({machine:'Atlas-7',stateDir:process.argv[1]})
    await app.dispatch('capabilities.run',{ref:'host.catalog.create',target:'Atlas-7',
      operationId:'parallel',args:${JSON.stringify(definition)}})
    app.close()
  `
  await Promise.all(Array.from({length:4},()=>new Promise((resolve,reject)=>{
    execFile(process.execPath,['--input-type=module','-e',script,stateDir],
      {timeout:12000},err=>err?reject(err):resolve())
  })))
  const call = open()
  assert.equal((await read(call,'operation.status',{operationId:'parallel'})).state,'COMPLETED')
})

test('partial and truncated installations never receive fresh local ledgers', t=>{
  const {open,stateDir} = fixture(t)
  writeFileSync(join(stateDir,'catalog.sqlite'),'')
  assert.throws(()=>open(),{code:'STATE_DISCONTINUITY'})
  assert.equal(existsSync(join(stateDir,'operations.sqlite')),false)
  assert.equal(existsSync(join(stateDir,'incidents.sqlite')),false)
  assert.equal(existsSync(join(stateDir,'continuity.sqlite')),false)
})

test('inspect conflict heads and select explicit existing branch or tombstone',async t=>{
  const {open,stateDir} = fixture(t)
  const dispatch = open()
  const row = await run(dispatch,'catalog.create',definition,'create')
  const all = (await read(dispatch,'catalog.list',{limit:50})).items
  const handlers = all.map(item=>item.handler)
  const primary = new Catalog(join(stateDir,'catalog.sqlite'),'Atlas-7',handlers)
  const peer = new Catalog(':memory:','Borealis_2',handlers)
  try {
    peer.merge(primary.exportChanges())
    const id = row.id
    const edited = peer.put({...definition,title:'Second version',inputSchema:row.inputSchema},row.revision)
    const removed = await run(dispatch,'catalog.delete',{id,expectedRevision:row.revision},'remove')
    primary.merge(peer.exportChanges())
    const conflict = (await read(dispatch,'catalog.list',{limit:50})).items.find(r=>r.id===id)
    assert.equal(conflict.conflict,true)
    const {branches} = await read(dispatch,'catalog.branches',{id})
    assert.deepEqual(branches.map(r=>r.revision).sort(),[removed.revision,edited.revision].sort())
    const args = {id,expectedRevision:conflict.revision,choice:edited.revision}
    await assert.rejects(run(dispatch,'catalog.resolve',{...args,choice:row.revision},'missing'),
      {code:'INVALID_CHOICE'})
    await assert.rejects(run(dispatch,'catalog.resolve',{...args,expectedRevision:row.revision},'old'),
      {code:'STALE_REVISION'})
    const result = await run(dispatch,'catalog.resolve',args,'select')
    assert.equal(result.title,'Second version')
    assert.equal(result.conflict,false)
    assert.equal(result.enabled,true)
    assert.equal((await read(dispatch,id)).platform,process.platform)
    peer.merge(primary.exportChanges())
    const deleted = peer.remove(id,result.revision)
    await run(dispatch,'catalog.edit',{...definition,expectedRevision:result.revision},'update')
    primary.merge(peer.exportChanges())
    const resolved = await run(dispatch,'catalog.resolve',
      {id,expectedRevision:primary.get(id).revision,choice:deleted.revision},'accept-delete')
    assert.equal(resolved.deleted,true)
    await assert.rejects(read(dispatch,id),{code:'TOOL_NOT_FOUND'})
    await assert.rejects(read(dispatch,'catalog.branches',{id:'mcp.heart'}),{code:'PROTECTED_TOOL'})
    await assert.rejects(run(dispatch,'catalog.resolve',{...args,id:'catalog.resolve'},'internal'),
      {code:'PROTECTED_TOOL'})
  } finally {
    primary.close()
    peer.close()
  }
})

test('the ledger from another installation fails even at the original file identity',t=>{
  const {open,close,stateDir} = fixture(t)
  open()
  close()
  const file = join(stateDir,'operations.sqlite')
  const before = statSync(file)
  const other = join(stateDir,'other')
  createApp({stateDir:other,machine:'Atlas-7'}).close()
  writeFileSync(file,readFileSync(join(other,'operations.sqlite')))
  assert.equal(statSync(file).ino,before.ino)
  assert.throws(()=>open(),{code:'STATE_DISCONTINUITY'})
})

test('identical file content returns NO_CHANGE on replay without staging',async t=>{
  const {open,stateDir} = fixture(t)
  const dispatch = open()
  const path = join(stateDir,'input')
  writeFileSync(path,'same')
  const {sha256} = await read(dispatch,'file.hash',{path})
  const args = {path,content:'same',expectedSha256:sha256}
  for (let i=0;i<2;i++) await assert.rejects(run(dispatch,'file.stage',args,'same'),{code:'NO_CHANGE'})
  assert.equal((await read(dispatch,'operation.status',{operationId:'same'})).declined,'NO_CHANGE')
})

test('in-place ledger rollback blocks replay of a witnessed operation without blocking local reads',async t=>{
  const {open,close,stateDir} = fixture(t)
  const path = join(stateDir,'input')
  writeFileSync(path,'original')
  const ledger = join(stateDir,'operations.sqlite')
  const marker = join(stateDir,'continuity.sqlite')
  open()
  close()
  const before = readFileSync(ledger)
  const initial = open()
  const {sha256} = await read(initial,'file.hash',{path})
  const args = {path,content:'private-canary',expectedSha256:sha256}
  await run(initial,'file.stage',args,'rollback')
  close()
  assert.equal(readFileSync(marker).includes('private-canary'),false)
  const stages = ()=>readdirSync(stateDir).filter(name=>name.startsWith('.twin-'))
  const originalStages = stages()
  assert.equal(originalStages.length,1)
  writeFileSync(ledger,before)
  for (let retry=0;retry<2;retry++) {
    const dispatch = open()
    assert.equal((await read(dispatch,'system.info')).platform,process.platform)
    await assert.rejects(run(dispatch,'file.stage',args,'rollback'),{code:'OPERATION_UNKNOWN'})
    await assert.rejects(run(dispatch,'file.stage',{...args,content:'different'},'rollback'))
    await assert.rejects(read(dispatch,'operation.status',{operationId:'rollback'}),{code:'OPERATION_UNKNOWN'})
    assert.deepEqual(stages(),originalStages)
    close()
  }
  const db = new DatabaseSync(ledger,{readOnly:true})
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,0) }
  finally { db.close() }
})

test('a mismatched witness never authorizes a completed replay',async t=>{
  const {open,close,stateDir} = fixture(t)
  await run(open(),'catalog.create',definition,'witness')
  close()
  const db = new DatabaseSync(join(stateDir,'continuity.sqlite'))
  try {
    const row = db.prepare('SELECT * FROM claims WHERE operationId=?').get('witness')
    assert.deepEqual(Object.keys(row).sort(),['digest','operationId'])
    assert.match(row.digest,/^[0-9a-f]{64}$/)
    db.prepare('UPDATE claims SET digest=?').run('a'.repeat(64))
  } finally { db.close() }
  await assert.rejects(run(open(),'catalog.create',definition,'witness'),{code:'OPERATION_UNKNOWN'})
})

test('resolving a conflict to a disabled branch preserves its comment state',async t=>{
  const {open,stateDir,restart} = fixture(t)
  const dispatch = open()
  const row = await run(dispatch,'catalog.create',definition,'create')
  const handlers = (await read(dispatch,'catalog.list',{limit:50})).items.map(item=>item.handler)
  const primary = new Catalog(join(stateDir,'catalog.sqlite'),'Atlas-7',handlers)
  const peer = new Catalog(':memory:','Borealis_2',handlers)
  try {
    peer.merge(primary.exportChanges())
    const id = row.id
    const disabled = peer.setEnabled(id,false,row.revision)
    await run(dispatch,'catalog.edit',{...definition,title:'Mine',expectedRevision:row.revision},'edit')
    primary.merge(peer.exportChanges())
    const resolved = await run(dispatch,'catalog.resolve',
      {id,expectedRevision:primary.get(id).revision,choice:disabled.revision},'resolve')
    assert.equal(resolved.enabled,false)
    await assert.rejects(read(restart(),id),{code:'TOOL_DISABLED'})
  } finally {
    primary.close()
    peer.close()
  }
})

test('a fresh MCP worker activates display and search defaults without trusting a peer hint',async t=>{
  const root=mkdtempSync(join(tmpdir(),'twin-profile-'))
  const stateDir=join(root,'state')
  const machine='Harbor_42'
  const apps=[]
  t.after(()=>{
    for (const app of apps.reverse()) app.close()
    rmSync(root,{recursive:true,force:true})
  })
  const first=createApp({machine,stateDir})
  apps.push(first)
  const {revision,values}=first.settings.current()
  first.settings.save({revision,values:{...values,serverTitle:'工房 MCP',searchLimit:1,compact:true,peerId:'Ridge_75'}})

  async function protocol(app) {
    const handle=(id,method,params={})=>app.handle({jsonrpc:'2.0',id,method,params})
    const initialized=await handle(1,'initialize',
      {protocolVersion:'2025-11-25',clientInfo:{name:'test',version:'1'},capabilities:{}})
    await app.handle({jsonrpc:'2.0',method:'notifications/initialized'})
    const list=await handle(2,'tools/list')
    return {info:initialized.result.serverInfo,tools:list.result.tools,handle}
  }

  const fresh=createApp({machine,stateDir})
  apps.push(fresh)
  const before=await protocol(first)
  const after=await protocol(fresh)
  assert.equal(before.info.title,machine)
  assert.equal(before.tools.length,4)
  assert.equal(after.info.name,before.info.name)
  assert.equal(after.info.title,'工房 MCP')
  assert.equal(after.tools.length,2)
  const search=after.tools.find(tool=>tool.name==='capabilities.search')
  assert.equal(search.inputSchema.properties.limit.default,1)
  assert.equal(fresh.settings.current().values.peerId,'Ridge_75')
  assert.deepEqual(after.tools.find(tool=>tool.name==='capabilities.define').inputSchema.properties.target.enum,[machine])
  assert.equal((await fresh.dispatch('capabilities.define',{ref:'host.system.info',mode:'read'})).machine,machine)
  await assert.rejects(fresh.dispatch('capabilities.define',{ref:'remote.system.info',mode:'read'}),{code:'PEER_UNAVAILABLE'})
  const query={query:'file'}
  assert.ok((await first.dispatch('capabilities.search',query)).matches.length>1)
  assert.equal((await fresh.dispatch('capabilities.search',query)).matches.length,1)
  assert.ok((await fresh.dispatch('capabilities.search',{...query,limit:3})).matches.length>1)
  const conflicting=createApp({machine,stateDir,compact:false,peerMachine:'Other_99'})
  apps.push(conflicting)
  const standalone=await protocol(conflicting)
  assert.equal(conflicting.settings.current().values.peerId,'Ridge_75')
  assert.equal(standalone.tools.length,4)
  assert.deepEqual(standalone.tools.find(tool=>tool.name==='capabilities.run').inputSchema.properties.target.enum,[machine])
  assert.equal((await read(conflicting.dispatch,'system.info')).machine,machine)
  await assert.rejects(conflicting.dispatch('capabilities.read',{ref:'remote.system.info'}),{code:'PEER_UNAVAILABLE'})

  for (const target of ['Ridge_75','Other_99']) {
    const args={ref:'remote.catalog.disable',target,operationId:'unpaired'}
    const compact=await after.handle(3,'tools/call',
      {name:'capabilities.define',arguments:{...args,mode:'run'}})
    const full=await standalone.handle(3,'tools/call',{name:'capabilities.run',arguments:args})
    assert.equal(compact.error?.code,-32602)
    assert.equal(full.error?.code,-32602)
  }
})
