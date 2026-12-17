import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, openSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { validId } from './settings.mjs'
import { maxHashBytes, validJobPath, workerCounters } from './job-worker.mjs'

export const jobIdPattern = '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$'
const jobIdRE=new RegExp(jobIdPattern)
const toolRE=/^(?!(?:host|remote)\.)[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/
const digestRE=/^[a-f0-9]{64}$/
const suffixes=['','-wal','-shm','-journal']
const limits={capacity:8, concurrency:2, retention:256, maxInputBytes:maxHashBytes,
  timeoutMs:120_000, pollMs:100}
const maxAttempts=3
const startupBusyMs=5000
const runtimeBusyMs=25
const now=()=>new Date().toISOString()
const terminal=new Set(['COMPLETED','CANCELLED','FAILED'])
const busy=error=>[5,6].includes(error?.errcode & 0xff)
const bounded=(value,max)=>Number.isSafeInteger(value) && value>=1 && value<=max
const ownerId=value=>typeof value==='string' && value.length<=128 &&
  /^[a-zA-Z0-9_-]+$/.test(value)

function check(ok,code='INVALID_INPUT') {
  if (!ok) throw Object.assign(new Error(code),{code})
}

export function jobSchedulerPath(operationsFile) {
  return join(dirname(operationsFile),'jobs.scheduler.sqlite')
}

function status(row) {
  const {jobId,target,tool,revision,state,attempts,createdAt,startedAt,finishedAt,processedBytes,totalBytes,
    result,error}=row
  return {jobId,target,tool,revision,state,attempts,createdAt,startedAt,finishedAt,
    progress:{processedBytes,totalBytes},...(result===null?{}:{result:JSON.parse(result)}),
    ...(error===null?{}:{error})}
}

function lockIdentity(path,create=false) {
  if (create) {
    try { closeSync(openSync(path,'wx',0o600)) }
    catch (error) { if (error.code!=='EEXIST') throw error }
  }
  let fileId
  for (const suffix of suffixes) {
    const stat=lstatSync(path+suffix,{bigint:true,throwIfNoEntry:false})
    check(!stat || (stat.isFile() && stat.nlink===1n && (!process.getuid || stat.uid===BigInt(process.getuid()))),
      'UNSAFE_STATE')
    if (!suffix && stat) fileId=stat.dev+':'+stat.ino
  }
  check(fileId,'JOB_SCHEDULER_DISCONTINUITY')
  return fileId
}

export class JobSchedulerFault extends Error {
  constructor(cause) {
    const code=['JOB_SCHEDULER_DISCONTINUITY','UNSAFE_STATE'].includes(cause?.code)
      ?cause.code:'JOB_SCHEDULER_UNAVAILABLE'
    super(code,{cause})
    this.code=code
  }
}

function verifyLock(path,expected,create=false) {
  try {
    const fileId=lockIdentity(path,create)
    check(!expected || fileId===expected,'JOB_SCHEDULER_DISCONTINUITY')
    return fileId
  } catch (error) { throw new JobSchedulerFault(error) }
}

// The job tables share the continuity-protected operations database. The independent
// SQLite file holds only the scheduler lock and releases it when a process dies.
export class Jobs {
  #db
  #machine
  #options
  #lockPath
  #lockId
  #lock
  #protectedFiles
  #assertPresent
  #authorize
  #workers=new Map()
  #leadersReady=false
  #timer
  #started=false
  #closed
  #claim
  #schedulerError

  constructor(file,machine,{protectedFiles=[],assertPresent=()=>{},authorize=()=>{},...options}={}) {
    check(validId(machine) && validJobPath(file) && Array.isArray(protectedFiles) &&
      protectedFiles.every(path=>typeof path==='string' && path.length<=4096) &&
      typeof assertPresent==='function' && typeof authorize==='function','INVALID_CONFIG')
    check(Object.keys(options).every(key=>Object.hasOwn(limits,key)),'INVALID_CONFIG')
    this.#options={...limits,...options}
    const {capacity,concurrency,retention,maxInputBytes,timeoutMs,pollMs}=this.#options
    check(bounded(capacity,limits.capacity) && bounded(concurrency,Math.min(limits.concurrency,capacity)) &&
      bounded(retention,limits.retention) && bounded(maxInputBytes,limits.maxInputBytes) &&
      bounded(timeoutMs,limits.timeoutMs) && bounded(pollMs,limits.pollMs),'INVALID_CONFIG')
    this.#machine=machine
    this.#assertPresent=assertPresent
    this.#authorize=authorize
    this.#lockPath=jobSchedulerPath(file)
    check(relative(file,this.#lockPath)!=='','INVALID_CONFIG')
    this.#protectedFiles=[...new Set([...protectedFiles,...[file,this.#lockPath]
      .flatMap(base=>suffixes.map(suffix=>base+suffix))])]
    this.#db=new DatabaseSync(file,{timeout:startupBusyMs})
    try {
      check(this.#db.prepare('PRAGMA journal_mode=WAL').get().journal_mode==='wal','JOB_STORE_UNAVAILABLE')
      this.#db.exec(`
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS job_identity(
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), machine TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS jobs(
          seq INTEGER PRIMARY KEY, jobId TEXT NOT NULL UNIQUE, owner TEXT NOT NULL,
          target TEXT NOT NULL, tool TEXT NOT NULL, revision TEXT NOT NULL, source TEXT,
          state TEXT NOT NULL CHECK(state IN('QUEUED','RUNNING','CANCELLING','COMPLETED','CANCELLED','FAILED')),
          attempts INTEGER NOT NULL DEFAULT 0, createdAt TEXT NOT NULL, startedAt TEXT, finishedAt TEXT,
          processedBytes INTEGER NOT NULL DEFAULT 0, totalBytes INTEGER, result TEXT, error TEXT,
          CHECK((finishedAt IS NULL)=(source IS NOT NULL))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state,seq);
        CREATE TABLE IF NOT EXISTS job_receipts(
          digest TEXT PRIMARY KEY, result TEXT NOT NULL, mac TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS job_scheduler_identity(
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), fileId TEXT NOT NULL
        ) STRICT;
      `)
      const identity=this.#db.prepare('SELECT machine FROM job_identity WHERE singleton=1')
      if (!identity.get()) this.#db.prepare('INSERT INTO job_identity VALUES(1,?) ON CONFLICT DO NOTHING').run(machine)
      check(identity.get().machine===machine,'TARGET_MISMATCH')
      this.#db.exec(`PRAGMA busy_timeout=${runtimeBusyMs}`)
    } catch (error) {
      this.#db.close()
      throw error
    }
  }

  #registeredLock() {
    return this.#db.prepare('SELECT fileId FROM job_scheduler_identity WHERE singleton=1').get()?.fileId
  }

  start() {
    check(!this.#closed,'CLOSED')
    if (this.#started) return
    this.#assertPresent()
    const registered=this.#registeredLock()
    let fileId,lock
    try {
      fileId=verifyLock(this.#lockPath,registered,!registered)
      lock=new DatabaseSync(this.#lockPath,{timeout:0})
      verifyLock(this.#lockPath,fileId)
      lock.prepare('PRAGMA schema_version').get()
    } catch (error) {
      lock?.close()
      const failure=error instanceof JobSchedulerFault?error:new JobSchedulerFault(error)
      this.#schedulerError=failure.code
      throw failure
    }
    try {
      if (!registered) {
        this.#db.exec(`PRAGMA busy_timeout=${startupBusyMs}`)
        try { this.#db.prepare('INSERT INTO job_scheduler_identity VALUES(1,?) ON CONFLICT DO NOTHING').run(fileId) }
        finally { this.#db.exec(`PRAGMA busy_timeout=${runtimeBusyMs}`) }
      }
      if (this.#registeredLock()!==fileId) {
        this.#schedulerError='JOB_SCHEDULER_DISCONTINUITY'
        throw new JobSchedulerFault({code:this.#schedulerError})
      }
    } catch (error) {
      lock.close()
      throw error
    }
    this.#lock=lock
    this.#lockId=fileId
    this.#started=true
    this.#schedulerError=undefined
    this.#schedule(0)
  }

  schedulerStatus() {
    if (this.#closed) return {state:'stopped'}
    if (this.#schedulerError) return {state:'blocked',error:this.#schedulerError}
    if (this.#started) return {state:this.#leadersReady?'active':'standby'}
    const registered=this.#registeredLock()
    try { if (registered) verifyLock(this.#lockPath,registered) }
    catch (error) { return {state:'blocked',error:error.code} }
    return {state:'stopped'}
  }

  #schedule(wait=this.#options.pollMs) {
    if (!this.#started || this.#closed) return
    clearTimeout(this.#timer)
    this.#timer=setTimeout(()=>this.#tick(),wait)
    this.#timer.unref()
  }

  #tick() {
    try {
      this.#assertPresent()
      verifyLock(this.#lockPath,this.#lockId)
      if (!this.#lock.isTransaction) this.#lock.exec('BEGIN IMMEDIATE')
      if (!this.#leadersReady) {
        this.#recover()
        this.#leadersReady=true
      }
      for (const [jobId,slot] of this.#workers) this.#checkWorker(jobId,slot)
      while (this.#workers.size<this.#options.concurrency && this.#dispatchNext()) { /* Fill available slots. */ }
      this.#schedulerError=undefined
    } catch (error) {
      if (!busy(error)) {
        this.#schedulerError=new JobSchedulerFault(error).code
        for (const slot of this.#workers.values()) this.#stop(slot)
      }
    } finally { this.#schedule() }
  }

  #dispatchNext() {
    const next=this.#db.prepare(`SELECT seq,owner,target,tool,revision FROM jobs WHERE state='QUEUED'
      ORDER BY seq LIMIT 1`).get()
    if (!next) return false
    const {seq,...binding}=next
    try { this.#authorize({...binding,handler:'file.hash'}) }
    catch (error) {
      if (busy(error)) throw error
      const code=/^[A-Z][A-Z_0-9]*$/.test(error?.code)?error.code:'JOB_AUTHORIZATION_FAILED'
      this.#transaction(()=>{
        this.#db.prepare(`UPDATE jobs SET state='FAILED',error=?,finishedAt=?,source=NULL
          WHERE seq=? AND state='QUEUED'`).run(code,now(),seq)
        this.#prune()
      })
      return true
    }
    const row=this.#db.prepare(`UPDATE jobs SET state='RUNNING',startedAt=?,attempts=attempts+1
      WHERE seq=? AND state='QUEUED' RETURNING jobId,source`).get(now(),seq)
    if (row) this.#spawn(row)
    return true
  }

  #transaction(fn,refuseBusy=false) {
    try { this.#db.exec('BEGIN IMMEDIATE') }
    catch (error) {
      // No provider callback has run, so the caller can seal a definite refusal.
      if (refuseBusy && busy(error)) throw Object.assign(new Error('JOB_STORE_BUSY',{cause:error}),{code:'JOB_STORE_BUSY'})
      throw error
    }
    try {
      const result=fn()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
      throw error
    }
  }

  #prune() {
    this.#db.prepare(`DELETE FROM jobs WHERE seq IN (
      SELECT seq FROM jobs WHERE finishedAt IS NOT NULL ORDER BY finishedAt DESC,seq DESC LIMIT -1 OFFSET ?
    )`).run(this.#options.retention)
  }

  #recover() {
    this.#transaction(()=>{
      const finishedAt=now()
      this.#db.prepare(`UPDATE jobs SET state='CANCELLED',finishedAt=?,source=NULL
        WHERE state='CANCELLING'`).run(finishedAt)
      this.#db.prepare(`UPDATE jobs SET state='FAILED',error='JOB_INTERRUPTED',finishedAt=?,source=NULL
        WHERE state='RUNNING' AND attempts>=?`).run(finishedAt,maxAttempts)
      this.#db.exec(`UPDATE jobs SET state='QUEUED',startedAt=NULL,processedBytes=0,totalBytes=NULL
        WHERE state='RUNNING'`)
      this.#prune()
    })
  }

  #spawn({jobId,source:path}) {
    const counters=new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT*3)
    const progress=new BigInt64Array(counters)
    Atomics.store(progress,workerCounters.size,-1n)
    const slot={progress,start:performance.now(),processed:0,total:null}
    this.#workers.set(jobId,slot)
    try {
      const worker=new Worker(new URL('./job-worker.mjs',import.meta.url),{
        workerData:{path,counters,maxBytes:this.#options.maxInputBytes,protectedFiles:this.#protectedFiles},
        execArgv:[]
      })
      slot.worker=worker
      worker.on('message',message=>{slot.message=message})
      worker.once('error',()=>{slot.error='JOB_WORKER_FAILED'})
      worker.once('exit',code=>{
        slot.exited=true
        if (code!==0) slot.error??='JOB_WORKER_FAILED'
      })
      worker.unref()
    } catch {
      slot.exited=true
      slot.error='JOB_WORKER_FAILED'
    }
  }

  #stop(slot) {
    Atomics.store(slot.progress,workerCounters.stop,1n)
    slot.stopping??=slot.worker?.terminate().catch(()=>{})
    return slot.stopping
  }

  #checkWorker(jobId,slot) {
    const processed=Number(Atomics.load(slot.progress,workerCounters.processed))
    const bytes=Number(Atomics.load(slot.progress,workerCounters.size))
    const total=bytes<0?null:bytes
    if (slot.exited) {
      this.#transaction(()=>{
        const row=this.#db.prepare('SELECT state FROM jobs WHERE jobId=?').get(jobId)
        if (!row) return
        const result=slot.message?.result
        const error=slot.error??slot.message?.error??(result?null:'JOB_WORKER_FAILED')
        const state=row.state==='CANCELLING'?'CANCELLED':error?'FAILED':'COMPLETED'
        this.#db.prepare(`UPDATE jobs SET state=?,source=NULL,finishedAt=?,processedBytes=?,totalBytes=?,
          result=?,error=? WHERE jobId=?`).run(state,now(),processed,total,
          state==='COMPLETED'?JSON.stringify(result):null,state==='FAILED'?error:null,jobId)
        this.#prune()
      })
      this.#workers.delete(jobId)
      return
    }
    const row=this.#db.prepare('SELECT state FROM jobs WHERE jobId=?').get(jobId)
    if (!row || row.state==='CANCELLING') this.#stop(slot)
    if (!slot.stopping && performance.now()-slot.start>=this.#options.timeoutMs) {
      slot.error='JOB_TIMEOUT'
      this.#stop(slot)
    }
    if (row && (processed!==slot.processed || total!==slot.total)) {
      this.#db.prepare('UPDATE jobs SET processedBytes=?,totalBytes=? WHERE jobId=?').run(processed,total,jobId)
      slot.processed=processed
      slot.total=total
    }
  }

  #write(fn) {
    check(!this.#closed,'CLOSED')
    check(this.#claim,'JOB_WRITER_REQUIRED')
    const {digest,sign}=this.#claim
    return this.#transaction(()=>{
      const value=fn()
      this.#db.prepare('INSERT INTO job_receipts VALUES(?,?,?)')
        .run(digest,JSON.stringify(value),sign(value))
      return value
    },true)
  }

  withClaim(digest,sign,apply) {
    check(typeof digest==='string' && digestRE.test(digest) && typeof sign==='function' &&
      typeof apply==='function')
    check(!this.#claim,'WRITE_IN_PROGRESS')
    this.#claim={digest,sign}
    try { return apply() } finally { this.#claim=undefined }
  }

  receipt(digest,verify) {
    check(!this.#closed,'CLOSED')
    const row=this.#db.prepare('SELECT result,mac FROM job_receipts WHERE digest=?').get(digest)
    if (!row) return undefined
    const result=JSON.parse(row.result)
    check(verify(result,row.mac),'OPERATION_UNKNOWN')
    return result
  }

  submit({owner,target,tool,revision,handler,args}) {
    check(ownerId(owner) && typeof tool==='string' && tool.length<=160 && toolRE.test(tool) &&
      typeof revision==='string' && digestRE.test(revision))
    check(target===this.#machine,'TARGET_MISMATCH')
    check(handler==='file.hash','JOB_UNSUPPORTED')
    check(args && Object.keys(args).length===1 && Object.hasOwn(args,'path') && validJobPath(args.path))
    return this.#write(()=>{
      check(!this.#schedulerError,this.#schedulerError)
      const registered=this.#registeredLock()
      if (registered) {
        try { verifyLock(this.#lockPath,registered) }
        catch (error) {
          this.#schedulerError=error.code
          throw error
        }
      }
      const {count}=this.#db.prepare('SELECT count(*) AS count FROM jobs WHERE finishedAt IS NULL').get()
      check(count<this.#options.capacity,'JOB_QUEUE_FULL')
      const jobId=randomUUID()
      this.#db.prepare(`INSERT INTO jobs(jobId,owner,target,tool,revision,source,state,createdAt)
        VALUES (?,?,?,?,?,?,'QUEUED',?)`).run(jobId,owner,target,tool,revision,args.path,now())
      return {jobId,target,tool,revision,state:'QUEUED'}
    })
  }

  #row(jobId,owner) {
    check(!this.#closed,'CLOSED')
    check(typeof jobId==='string' && jobIdRE.test(jobId) && ownerId(owner))
    const row=this.#db.prepare('SELECT * FROM jobs WHERE jobId=? AND owner=?').get(jobId,owner)
    check(row,'JOB_NOT_FOUND')
    return row
  }

  status(jobId,owner) {
    return status(this.#row(jobId,owner))
  }

  cancel(jobId,owner) {
    return this.#write(()=>{
      const row=this.#row(jobId,owner)
      if (terminal.has(row.state) || row.state==='CANCELLING') return status(row)
      if (row.state==='QUEUED') {
        this.#db.prepare(`UPDATE jobs SET state='CANCELLED',source=NULL,finishedAt=? WHERE jobId=?`)
          .run(now(),jobId)
        const value=this.status(jobId,owner)
        this.#prune()
        return value
      }
      this.#db.prepare(`UPDATE jobs SET state='CANCELLING' WHERE jobId=?`).run(jobId)
      return this.status(jobId,owner)
    })
  }

  close() {
    if (this.#closed) return this.#closed
    clearTimeout(this.#timer)
    const pending=[...this.#workers.values()].filter(slot=>!slot.exited).map(slot=>this.#stop(slot))
    const finish=()=>{
      this.#workers.clear()
      this.#lock?.close()
      this.#db.close()
    }
    if (pending.length) this.#closed=Promise.all(pending).then(finish)
    else {
      finish()
      this.#closed=Promise.resolve()
    }
    return this.#closed
  }
}
