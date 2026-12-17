import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createApp } from '../src/app.mjs'
import { Catalog } from '../src/catalog.mjs'

const machine='Atlas-7'
const submit='job.submit', status='job.status', cancel='job.cancel'
const done=new Set(['COMPLETED','CANCELLED','FAILED'])

function fixture(t,compact=false) {
  const root=mkdtempSync(join(tmpdir(),'twin-job-api-'))
  const options={machine,compact,stateDir:join(root,'state')}
  const path=join(root,'source')
  writeFileSync(path,'job fixture')
  const apps=[]
  const open=(startJobs=true)=>{
    const app=createApp({...options,startJobs})
    apps.push(app)
    return app
  }
  t.after(async()=>{
    for (const app of apps) await app.close()
    rmSync(root,{recursive:true,force:true})
  })
  return {options,path,open,root}
}

function call(app,mode,id,args,operationId,target=machine,compact=false) {
  const options={ref:'host.'+id,...args && {args},...operationId && {operationId,target}}
  return compact?app.dispatch('capabilities.define',{...options,mode}):app.dispatch('capabilities.'+mode,options)
}

async function waitFor(app,jobId,predicate,compact=false) {
  for (let attempt=0;attempt<100;attempt++) {
    const sample=await call(app,'read',status,{jobId},undefined,machine,compact)
    if (predicate(sample)) return sample
    await delay(25)
  }
  assert.fail('job did not reach the expected state within 2.5 seconds')
}

for (const compact of [false,true]) test('MCP discovery retains wrapper count and serves health while a hash job runs, compact='+compact,async t=>{
  const {open,path}=fixture(t,compact)
  const app=open()
  truncateSync(path,128*1024*1024)
  let rpcId=0
  const rpc=(method,params)=>app.handle({jsonrpc:'2.0',id:++rpcId,method,params})
  await rpc('initialize',{protocolVersion:'2025-11-25',clientInfo:{name:'jobs fixture',version:'1'},capabilities:{}})
  await app.handle({jsonrpc:'2.0',method:'notifications/initialized'})
  assert.equal((await rpc('tools/list')).result.tools.length,compact?2:4)
  async function tool(mode,id,args,operationId) {
    const options={ref:'host.'+id,...args && {args},...operationId && {operationId,target:machine}}
    const response=await rpc('tools/call',{name:compact?'capabilities.define':'capabilities.'+mode,
      arguments:compact?{...options,mode}:options})
    assert.equal(response.error,undefined)
    assert.equal(response.result.isError,undefined)
    return response.result.structuredContent
  }
  const search=await rpc('tools/call',{name:'capabilities.search',arguments:{query:'submit hash job'}})
  assert.ok(search.result.structuredContent.matches.some(({ref})=>ref==='host.job.submit'))
  const capability=await tool('describe','file.hash')
  const input={ref:'host.file.hash',expectedRevision:capability.revision,args:{path}}
  const jobs=await Promise.all([tool('run',submit,input,'submit-first'),tool('run',submit,input,'submit-second')])
  assert.notEqual(jobs[0].jobId,jobs[1].jobId)
  assert.ok(jobs.every(job=>job.state==='QUEUED'))
  await waitFor(app,jobs[0].jobId,item=>item.state==='RUNNING',compact)
  const [health,info,progress]=await Promise.all([tool('read','mcp.heart'),tool('read','system.info'),
    tool('read',status,{jobId:jobs[0].jobId})])
  assert.equal(health.machine,machine)
  assert.equal(info.machine,machine)
  assert.ok(['RUNNING','COMPLETED'].includes(progress.state))
  const expected=await tool('read','file.hash',{path})
  for (const {jobId} of jobs) {
    const result=await waitFor(app,jobId,item=>done.has(item.state),compact)
    assert.equal(result.state,'COMPLETED')
    assert.deepEqual(result.result,expected)
    assert.deepEqual(result.progress,{processedBytes:expected.size,totalBytes:expected.size})
    assert.deepEqual(result.controls,{submit:'host.job.submit',status:'host.job.status',cancel:'host.job.cancel'})
    assert.equal(Object.hasOwn(result,'path'),false)
  }
  assert.deepEqual(await tool('run',submit,input,'submit-first'),jobs[0])
})

test('queued admissions, guarded cancellations and re-authorization survive restart',async t=>{
  const {open,path}=fixture(t)
  let app=open(false)
  const alias={id:'fixture.hash',handler:'file.hash',title:'Fixture hash',description:'Read only hash fixture'}
  const hash=await call(app,'run','catalog.create',alias,'create-hash')
  const input={ref:'host.'+alias.id,expectedRevision:hash.revision,args:{path}}
  const pending=await Promise.all(Array.from({length:8},(_,index)=>call(app,'run',submit,input,'queued-'+index)))
  await assert.rejects(call(app,'run',submit,input,'overflow'),{code:'JOB_QUEUE_FULL'})
  await assert.rejects(call(app,'run',submit,input,'overflow'),{code:'JOB_QUEUE_FULL'})
  const cancelArgs={jobId:pending[0].jobId}
  const receipt=await call(app,'run',cancel,cancelArgs,'cancel-queued')
  assert.equal(receipt.state,'CANCELLED')
  await call(app,'run',submit,input,'capacity-released')
  await call(app,'run','catalog.edit',{...alias,title:'Changed fixture',expectedRevision:hash.revision},'edit-hash')
  await app.close()

  app=open()
  assert.deepEqual(await call(app,'run',cancel,cancelArgs,'cancel-queued'),receipt)
  assert.deepEqual(await call(app,'run',submit,input,'queued-0'),pending[0])
  await assert.rejects(call(app,'run',submit,{...input,args:{path:path+'-other'}},'queued-0'),{code:'OPERATION_CONFLICT'})
  assert.equal((await call(app,'read','operation.status',{operationId:'queued-0'})).state,'COMPLETED')
  const stale=await waitFor(app,pending[1].jobId,item=>done.has(item.state))
  assert.equal(stale.state,'FAILED')
  assert.equal(stale.error,'STALE_REVISION')
  assert.equal(stale.progress.processedBytes,0)
})

test('jobs reject remote and mutable handlers and protect the scheduler and state files',async t=>{
  const {open,options,path,root}=fixture(t)
  const app=open()
  const hash=await call(app,'describe','file.hash')
  const write=await call(app,'describe','file.stage')
  const input={ref:'host.file.hash',expectedRevision:hash.revision,args:{path}}
  await assert.rejects(call(app,'read',submit,input),{code:'READ_ONLY_REQUIRED'})
  await assert.rejects(call(app,'run',status,{jobId:'1e0e0d74-c474-4d52-9644-24792b19f59e'},'status-write'),
    {code:'WRITE_REQUIRED'})
  await assert.rejects(call(app,'run',submit,input,'wrong-target','Other_2'),{code:'TARGET_MISMATCH'})
  await assert.rejects(call(app,'run',submit,{...input,ref:'remote.file.hash'},'remote-job'),{code:'PEER_UNAVAILABLE'})
  await assert.rejects(call(app,'run',submit,{...input,ref:write.ref,expectedRevision:write.revision},'write-job'),
    {code:'JOB_UNSUPPORTED'})
  for (const [index,basename] of ['continuity.sqlite','operations.sqlite','jobs.scheduler.sqlite','jobs.scheduler.sqlite-journal'].entries()) {
    const protectedPath=join(options.stateDir,basename)
    await assert.rejects(call(app,'run',submit,{...input,args:{path:protectedPath}},'protected-'+index),{code:'PROTECTED_STATE'})
    await assert.rejects(call(app,'read','file.hash',{path:protectedPath}),{code:'PROTECTED_STATE'})
  }
  const hardlink=join(root,'linked.sqlite')
  linkSync(join(options.stateDir,'continuity.sqlite'),hardlink)
  await assert.rejects(call(app,'run',submit,{...input,args:{path:hardlink}},'protected-link'),{code:'PROTECTED_STATE'})
  rmSync(hardlink)
  assert.equal(readFileSync(path,'utf8'),'job fixture')
  const final=await call(app,'run',submit,input,'after-refusals')
  const complete=await waitFor(app,final.jobId,item=>done.has(item.state))
  assert.equal(complete.state,'COMPLETED')
})

test('owner definitions keep occupied job names and a prior receipt remains bound to its original ref',async t=>{
  const {open,options,path}=fixture(t)
  let app=open(false)
  const hash=await call(app,'describe','file.hash')
  const info=await call(app,'describe','system.info')
  const input={ref:'host.file.hash',expectedRevision:hash.revision,args:{path}}
  const prior=await call(app,'run',submit,input,'prior-submit')
  const {items}=await call(app,'read','catalog.list',{limit:50})
  await app.close()

  const catalog=new Catalog(join(options.stateDir,'catalog.sqlite'),machine,items.map(item=>item.handler))
  const owners=[submit,status,cancel,'job.submit_2'].map(id=>catalog.put({id,handler:'system.info',
    title:'Owner '+id,description:'Fixture owner binding',inputSchema:info.inputSchema}))
  catalog.close()
  app=open(false)
  for (const owner of owners) {
    assert.equal((await call(app,'describe',owner.id)).revision,owner.revision)
    assert.deepEqual(app.toolbox.inspect({id:owner.id}).current,owner)
  }
  assert.deepEqual(await call(app,'run',submit,input,'prior-submit'),prior)
  await assert.rejects(call(app,'run',submit,input,'stale-alias'),{code:'JOB_ALIAS_CHANGED'})
  const active=(await call(app,'describe','job.submit_3')).controls
  assert.deepEqual(active,{submit:'host.job.submit_3',status:'host.job.status_2',cancel:'host.job.cancel_2'})
  await assert.rejects(call(app,'run','catalog.create',{id:'job.submit_3',handler:'system.info',
    title:'Fixture',description:'Fixture'},'cannot-claim-active-alias'),{code:'PROTECTED_TOOL'})
  const queued=await call(app,'run','job.submit_3',input,'alternate-submit')
  const fallback=await call(app,'read','job.status_2',{jobId:queued.jobId})
  assert.equal(fallback.state,'QUEUED')
  assert.deepEqual(fallback.controls,active)
  assert.equal((await call(app,'run','job.cancel_2',{jobId:queued.jobId},'alternate-cancel')).state,'CANCELLED')
  assert.equal((await call(app,'read',submit,{})).machine,machine)
})

test('a worker loss after durable enqueue reconciles the original signed job without a duplicate',async t=>{
  const {open,options,path}=fixture(t)
  const initial=open(false)
  const hash=await call(initial,'describe','file.hash')
  const args={ref:'host.file.hash',expectedRevision:hash.revision,args:{path}}
  await initial.close()
  const moduleURL=new URL('../src/app.mjs',import.meta.url).href
  const code=`
    import { DatabaseSync } from 'node:sqlite'
    import { createApp } from ${JSON.stringify(moduleURL)}
    const [options,args]=JSON.parse(process.argv[1])
    const app=createApp({...options,startJobs:false})
    const prepare=DatabaseSync.prototype.prepare
    DatabaseSync.prototype.prepare=function(sql) {
      if (sql.includes('UPDATE effects SET outcome')) process.exit(73)
      return prepare.call(this,sql)
    }
    await app.dispatch('capabilities.run',{ref:'host.job.submit',target:options.machine,operationId:'interrupted',args})
  `
  const child=spawnSync(process.execPath,['--input-type=module','-e',code,JSON.stringify([options,args])],
    {encoding:'utf8',timeout:10000})
  assert.equal(child.status,73,child.stderr)
  const app=open()
  const recovered=await call(app,'run',submit,args,'interrupted')
  const result=await waitFor(app,recovered.jobId,item=>done.has(item.state))
  assert.equal(result.state,'COMPLETED')
  assert.equal(result.result.sha256,createHash('sha256').update(readFileSync(path)).digest('hex'))
  assert.deepEqual(await call(app,'run',submit,args,'interrupted'),recovered)
})

test('one-shot setup and health probes preserve queued jobs and their remaining attempts',async t=>{
  const {open,options,path}=fixture(t)
  const app=open(false)
  const hash=await call(app,'describe','file.hash')
  const input={ref:'host.file.hash',expectedRevision:hash.revision,args:{path}}
  const {jobId}=await call(app,'run',submit,input,'queued-during-probes')
  const before=await call(app,'read',status,{jobId})
  await app.close()
  const run=(name,args=[])=>spawnSync(process.execPath,[fileURLToPath(new URL(`../src/${name}.mjs`,import.meta.url)),
    '--machine',machine,'--state',options.stateDir,...args],{encoding:'utf8',timeout:10000})
  const setup=run('main',['--setup'])
  assert.equal(setup.status,0,setup.stderr)
  for (let probe=0;probe<3;probe++) {
    const result=run('check')
    assert.equal(result.status,0,result.stderr)
    const observation=JSON.parse(result.stdout)
    assert.equal(observation.ok,true)
    assert.equal(observation.jobs,undefined)
  }
  assert.equal(existsSync(join(options.stateDir,'jobs.scheduler.sqlite')),false)
  const preserved=open(false)
  assert.deepEqual(await call(preserved,'read',status,{jobId}),before)
  assert.equal(before.state,'QUEUED')
  assert.equal(before.attempts,0)
})

for (const [fault,error] of [
  ['missing','JOB_SCHEDULER_DISCONTINUITY'],
  ['replaced','JOB_SCHEDULER_DISCONTINUITY'],
  ['unsafe','UNSAFE_STATE'],
  ['corrupt','JOB_SCHEDULER_UNAVAILABLE']
]) test('scheduler '+fault+' preserves MCP and refuses only new submissions',
  async t=>{
    const {open,options,path}=fixture(t)
    await open().close()
    const initial=open(false)
    const hash=await call(initial,'describe','file.hash')
    const args={ref:'host.file.hash',expectedRevision:hash.revision,args:{path}}
    const prior=await call(initial,'run',submit,args,'before-scheduler-fault')
    await initial.close()
    const lock=join(options.stateDir,'jobs.scheduler.sqlite'), held=lock+'.held'
    const contents=readFileSync(lock)
    if (fault==='corrupt') writeFileSync(lock,Buffer.alloc(4096,0x56))
    else renameSync(lock,held)
    if (fault==='replaced') writeFileSync(lock,'')
    if (fault==='unsafe') mkdirSync(lock)
    if (fault==='missing') {
      const check=fileURLToPath(new URL('../src/check.mjs',import.meta.url))
      const probe=spawnSync(process.execPath,[check,'--machine',machine,'--state',options.stateDir],
        {encoding:'utf8',timeout:10000})
      assert.equal(probe.status,0,probe.stderr)
      const observation=JSON.parse(probe.stdout)
      assert.equal(observation.ok,true)
      assert.deepEqual(observation.jobs,{state:'blocked',error})
      assert.equal(existsSync(lock),false)
    }

    const app=open()
    const health=await call(app,'read','mcp.heart')
    assert.equal(health.machine,machine)
    assert.deepEqual(health.jobs,{state:'blocked',error})
    assert.equal((await call(app,'read',status,{jobId:prior.jobId})).attempts,0)
    assert.deepEqual(await call(app,'run',submit,args,'before-scheduler-fault'),prior)
    await assert.rejects(call(app,'run',submit,args,'during-scheduler-fault'),{code:error})
    const refusal=await call(app,'read','operation.status',{operationId:'during-scheduler-fault'})
    assert.equal(refusal.state,'COMPLETED')
    assert.equal(refusal.declined,error)
    const cancellation=await call(app,'run',cancel,{jobId:prior.jobId},'cancel-during-scheduler-fault')
    assert.equal(cancellation.state,'CANCELLED')
    const local=await call(app,'read','file.hash',{path})
    assert.equal(local.sha256,createHash('sha256').update(readFileSync(path)).digest('hex'))
    const alias=await call(app,'run','catalog.create',{id:'fixture.local_hash',handler:'file.hash',
      title:'Readable file',description:'Fixture alias'},'catalog-during-scheduler-fault')
    assert.equal(alias.enabled,true)
    await app.close()

    if (fault==='corrupt') writeFileSync(lock,contents)
    else {
      rmSync(lock,{force:true,recursive:true})
      renameSync(held,lock)
    }
    const restored=open()
    assert.equal((await call(restored,'read','mcp.heart')).jobs,undefined)
    assert.deepEqual(await call(restored,'run',cancel,{jobId:prior.jobId},'cancel-during-scheduler-fault'),cancellation)
    await assert.rejects(call(restored,'run',submit,args,'during-scheduler-fault'),{code:error})
    const admitted=await call(restored,'run',submit,args,'after-scheduler-restore')
    assert.equal((await waitFor(restored,admitted.jobId,item=>done.has(item.state))).state,'COMPLETED')
  })
