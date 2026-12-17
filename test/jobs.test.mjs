import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { once } from 'node:events'
import { link, truncate, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createApp } from '../src/app.mjs'
import { Jobs, jobSchedulerPath } from '../src/jobs.mjs'

const machine='Atlas-7'
const owner='local-owner'
const revision='1'.repeat(64)
const sign=value=>createHmac('sha256','disposable-test-key').update(JSON.stringify(value)).digest('hex')
const digest=label=>createHash('sha256').update(label).digest('hex')
const readRequest=path=>({owner,target:machine,tool:'file.hash',revision,handler:'file.hash',args:{path}})
const submit=(jobs,path,operation)=>jobs.withClaim(digest(operation),sign,()=>jobs.submit(readRequest(path)))
const cancel=(jobs,job,operation)=>jobs.withClaim(digest(operation),sign,()=>jobs.cancel(job.jobId,owner))

async function fixture(t,{app=false}={}) {
  const root=await mkdtemp(join(tmpdir(),'twin-jobs-'))
  const applications=[]
  t.after(async()=>{
    await Promise.all(applications.reverse().map(instance=>instance.close()))
    await rm(root,{recursive:true,force:true})
  })
  const stateDir=join(root,'state')
  if (app) applications.push(createApp({machine,stateDir,startJobs:false}))
  const database=join(app?stateDir:root,'operations.sqlite')
  return {root,database,app:applications[0],jobs:options=>{
    const jobs=new Jobs(database,machine,{pollMs:10,...options})
    applications.push(jobs)
    return jobs
  }}
}

async function eventually(probe,timeoutMs=10_000) {
  const end=performance.now()+timeoutMs
  let observed
  while (performance.now()<end) {
    observed=await probe()
    if (observed) return observed
    await delay(5)
  }
  assert.fail('Timed out waiting for job state')
}

function waitFor(jobs,job,...states) {
  return eventually(()=>{
    const status=jobs.status(job.jobId,owner)
    return states.includes(status.state) && status
  })
}

async function sparseFile(root,name,megabytes) {
  const path=join(root,name)
  await writeFile(path,'')
  await truncate(path,megabytes*1024*1024)
  return path
}

function emptyDigest(megabytes) {
  const hash=createHash('sha256')
  const bytes=Buffer.alloc(1024*1024)
  for (let i=0; i<megabytes; i++) hash.update(bytes)
  return hash.digest('hex')
}

test('bounds admission and binds lifecycle effects to provider receipts',async t=>{
  const {root,database,jobs:openJobs}=await fixture(t)
  const path=join(root,'source')
  await writeFile(path,'unchanged bytes')
  const jobs=openJobs({capacity:2,retention:1})
  const first=submit(jobs,path,'first')
  const second=submit(jobs,path,'second')
  assert.throws(()=>jobs.submit(readRequest(path)),{code:'JOB_WRITER_REQUIRED'})
  assert.throws(()=>submit(jobs,path,'overflow'),{code:'JOB_QUEUE_FULL'})
  assert.equal(jobs.receipt(digest('overflow'),()=>true),undefined)
  assert.deepEqual(jobs.receipt(digest('first'),(value,mac)=>sign(value)===mac),first)
  assert.throws(()=>jobs.receipt(digest('first'),()=>false),{code:'OPERATION_UNKNOWN'})
  assert.throws(()=>jobs.status(first.jobId,'other-owner'),{code:'JOB_NOT_FOUND'})
  assert.throws(()=>jobs.withClaim(digest('unsupported'),sign,
    ()=>jobs.submit({...readRequest(path),handler:'file.apply'})),{code:'JOB_UNSUPPORTED'})
  assert.equal(cancel(jobs,first,'cancel-first').state,'CANCELLED')
  assert.throws(()=>submit(jobs,path,'first'))
  assert.throws(()=>jobs.withClaim(digest('signer-error'),()=>{throw new Error('test')},
    ()=>jobs.submit(readRequest(path))),/test/)
  const third=submit(jobs,path,'third')
  assert.throws(()=>submit(jobs,path,'overflow-again'),{code:'JOB_QUEUE_FULL'})
  assert.equal(cancel(jobs,second,'cancel-second').state,'CANCELLED')
  assert.throws(()=>jobs.status(first.jobId,owner),{code:'JOB_NOT_FOUND'})
  assert.equal(jobs.receipt(digest('cancel-first'),(value,mac)=>sign(value)===mac).state,'CANCELLED')
  assert.equal(jobs.status(third.jobId,owner).state,'QUEUED')
  const db=new DatabaseSync(database,{readOnly:true})
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM jobs').get().n,2)
    assert.equal(db.prepare('SELECT source FROM jobs WHERE jobId=?').get(second.jobId).source,null)
  } finally { db.close() }
})

test('classifies lock contention before a provider transaction without reclassifying later errors',async t=>{
  const {root,database,jobs:openJobs}=await fixture(t)
  const jobs=openJobs()
  const path=join(root,'candidate')
  const job=submit(jobs,path,'existing')
  const lock=new DatabaseSync(database)
  try {
    lock.exec('BEGIN IMMEDIATE')
    assert.throws(()=>submit(jobs,path,'lock-submit'),{code:'JOB_STORE_BUSY'})
    assert.throws(()=>cancel(jobs,job,'lock-cancel'),{code:'JOB_STORE_BUSY'})
    lock.exec('ROLLBACK')
    assert.equal(jobs.status(job.jobId,owner).state,'QUEUED')
    assert.equal(jobs.receipt(digest('lock-submit'),()=>true),undefined)
    assert.equal(jobs.receipt(digest('lock-cancel'),()=>true),undefined)
    const error=Object.assign(new Error('test signer error'),{errcode:5})
    assert.throws(()=>jobs.withClaim(digest('late-error'),()=>{throw error},
      ()=>jobs.submit(readRequest(path))),caught=>caught===error)
    assert.equal(jobs.receipt(digest('late-error'),()=>true),undefined)
    assert.equal(lock.prepare('SELECT count(*) AS n FROM jobs').get().n,1)
  } finally { lock.close() }
})

test('hashes files in at most two workers while health responds and cancellation stops running work',async t=>{
  const {root,app,jobs:openJobs}=await fixture(t,{app:true})
  const size=512
  const expected=emptyDigest(size)
  const path=await sparseFile(root,'large',size)
  const jobs=openJobs()
  const standby=openJobs()
  const [first,second,third]=['one','two','three'].map(id=>submit(jobs,path,id))
  jobs.start()
  await waitFor(jobs,first,'RUNNING')
  standby.start()
  await waitFor(jobs,second,'RUNNING')
  assert.equal(standby.schedulerStatus().state,'standby')
  assert.equal(jobs.status(third.jobId,owner).state,'QUEUED')
  await eventually(()=>{
    const sample=jobs.status(first.jobId,owner)
    return sample.state==='RUNNING' && sample.progress.processedBytes>0 &&
      sample.progress.processedBytes<sample.progress.totalBytes
  })
  const start=performance.now()
  const observed=await app.dispatch('capabilities.read',{ref:'host.mcp.heart'})
  assert.ok(observed.state)
  assert.ok(performance.now()-start<500,'health must respond during real concurrent reads')
  const provisional=cancel(standby,second,'cancel-running')
  assert.equal(provisional.state,'CANCELLING')
  const stopped=await waitFor(standby,second,'CANCELLED')
  assert.ok(stopped.progress.processedBytes<size*1024*1024)
  assert.equal(stopped.attempts,1)
  assert.equal(Object.hasOwn(stopped,'result'),false)
  const completed=await waitFor(standby,first,'COMPLETED')
  assert.deepEqual(completed.result,{size:size*1024*1024,sha256:expected})
  assert.equal(completed.attempts,1)
  await waitFor(jobs,third,'COMPLETED')
  assert.equal(cancel(jobs,first,'cancel-complete').state,'COMPLETED')
})

test('recovers after explicit stop and preserves completed and cancelled work',async t=>{
  const {root,jobs:openJobs}=await fixture(t)
  const tiny=join(root,'tiny')
  await writeFile(tiny,'test')
  const path=await sparseFile(root,'large',512)
  const jobs=openJobs({concurrency:1})
  jobs.start()
  const done=submit(jobs,tiny,'done')
  await waitFor(jobs,done,'COMPLETED')
  const running=submit(jobs,path,'running')
  await waitFor(jobs,running,'RUNNING')
  const queued=submit(jobs,tiny,'queued')
  const cancelled=submit(jobs,tiny,'cancelled')
  cancel(jobs,cancelled,'cancel-before-start')
  await jobs.close()
  const reopened=openJobs({concurrency:1})
  assert.equal(reopened.status(running.jobId,owner).state,'RUNNING')
  assert.equal(reopened.status(queued.jobId,owner).state,'QUEUED')
  reopened.start()
  assert.equal((await waitFor(reopened,running,'COMPLETED')).attempts,2)
  assert.equal((await waitFor(reopened,queued,'COMPLETED')).attempts,1)
  assert.equal(reopened.status(done.jobId,owner).attempts,1)
  assert.equal(reopened.status(cancelled.jobId,owner).attempts,0)
  assert.deepEqual(reopened.receipt(digest('done'),(value,mac)=>sign(value)===mac),done)
})

test('recovers a running read after its scheduler process is killed',{timeout:15_000},async t=>{
  const {root,database,jobs:openJobs}=await fixture(t)
  const path=await sparseFile(root,'crash-file',512)
  const jobs=openJobs({concurrency:1})
  const job=submit(jobs,path,'crash')
  const runner=new URL('../src/jobs.mjs',import.meta.url).href
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import {Jobs} from ${JSON.stringify(runner)}
    const jobs=new Jobs(process.argv[1],${JSON.stringify(machine)},{pollMs:5,concurrency:1})
    jobs.start()
    setInterval(()=>{
      const status=jobs.status(process.argv[2],'local-owner')
      if (status.state==='RUNNING') process.stdout.write('running\\n')
    },5)
  `,database,job.jobId],{stdio:['ignore','pipe','pipe']})
  const exited=once(child,'exit')
  t.after(async()=>{ child.kill('SIGKILL'); await exited })
  const running=once(child.stdout,'data')
  const first=await Promise.race([running,exited.then(()=>assert.fail('scheduler exited early'))])
  assert.match(first[0].toString(),/running/)
  jobs.start()
  await delay(30)
  assert.equal(jobs.schedulerStatus().state,'standby')
  child.kill('SIGKILL')
  await exited
  assert.equal((await waitFor(jobs,job,'COMPLETED')).attempts,2)
})

test('rechecks catalog authorization before starting a persisted read',async t=>{
  const {root,jobs:openJobs}=await fixture(t)
  const path=await sparseFile(root,'authorized',1)
  const writer=openJobs()
  const job=submit(writer,path,'authorized')
  await writer.close()
  let checked
  const worker=openJobs({authorize:binding=>{
    checked=binding
    throw Object.assign(new Error('test'),{code:'STALE_REVISION'})
  }})
  worker.start()
  const status=await waitFor(worker,job,'FAILED')
  assert.deepEqual(checked,{owner,target:machine,tool:'file.hash',revision,handler:'file.hash'})
  assert.equal(status.error,'STALE_REVISION')
  assert.equal(status.attempts,0)
  assert.deepEqual(status.progress,{processedBytes:0,totalBytes:null})
})

test('rejects replacement of the scheduler lock and times out long reads',async t=>{
  const {root,database,jobs:openJobs}=await fixture(t)
  const path=await sparseFile(root,'timed',512)
  const jobs=openJobs({timeoutMs:1})
  jobs.start()
  const job=submit(jobs,path,'timed')
  assert.equal((await waitFor(jobs,job,'FAILED')).error,'JOB_TIMEOUT')
  await jobs.close()
  const lock=jobSchedulerPath(database)
  await rename(lock,lock+'.moved')
  await writeFile(lock,'')
  const reopened=openJobs()
  assert.throws(()=>reopened.start(),{code:'JOB_SCHEDULER_DISCONTINUITY'})
  assert.throws(()=>submit(reopened,path,'after-lock-replacement'),{code:'JOB_SCHEDULER_DISCONTINUITY'})
  assert.equal(reopened.status(job.jobId,owner).error,'JOB_TIMEOUT')
})

test('worker rejects protected file aliases and enforces input byte bounds',async t=>{
  const {root,database,jobs:openJobs}=await fixture(t)
  const protectedFile=join(root,'private')
  const alias=join(root,'alias')
  await writeFile(protectedFile,'do not hash')
  await link(protectedFile,alias)
  const path=await sparseFile(root,'large',1)
  const jobs=openJobs({maxInputBytes:100,protectedFiles:[protectedFile]})
  const requests=[
    [alias,'alias','PROTECTED_STATE'],
    [database,'database','PROTECTED_STATE'],
    [path,'limit','JOB_INPUT_TOO_LARGE'],
    [root,'directory','NOT_FILE']
  ].map(([file,id,error])=>[submit(jobs,file,id),error])
  jobs.start()
  for (const [job,error] of requests) {
    const failed=await waitFor(jobs,job,'FAILED')
    assert.equal(failed.error,error)
    assert.equal(Object.hasOwn(failed,'result'),false)
    assert.equal(Object.hasOwn(failed,'source'),false)
  }
})
