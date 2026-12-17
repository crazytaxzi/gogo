import { randomUUID, randomBytes, createCipheriv, createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync, openSync, closeSync } from 'node:fs'
import { join, relative, isAbsolute, dirname, basename, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { jobSchedulerPath } from './jobs.mjs'

const required = {
  incidents:['supervisor','journal','outbox'],
  operations:['operations_identity','operations'],
  catalog:['changes','superseded']
}
const names = Object.keys(required)
const suffixes = ['','-wal','-shm','-journal']
const inspect = path => lstatSync(path,{bigint:true,throwIfNoEntry:false})
const identity = stat => stat && stat.dev+':'+stat.ino
const owned = stat => !process.getuid || stat.uid===BigInt(process.getuid())

function check(ok,code='STATE_DISCONTINUITY') {
  if (!ok) throw Object.assign(new Error(code),{code})
}

function queryStore(path,fn,readOnly=true) {
  const db = new DatabaseSync(path,{readOnly,timeout:5000})
  try { return fn(db) } finally { db.close() }
}

// Read existing stores without running any component's create-if-missing logic.
// A standalone incident journal is legitimate only before its first enrollment.
function verify(path,name,machine,token) {
  queryStore(path,db=>{
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name)
    check(required[name].every(table=>tables.includes(table)))
    check(db.prepare('PRAGMA quick_check').get().quick_check==='ok')
    if (token) {
      const row = db.prepare('SELECT * FROM twin_identity WHERE singleton=1').get()
      check(row?.token===token && row.name===name)
    } else check(name==='incidents' && !tables.includes('twin_identity'))
    if (name==='incidents') {
      const state = JSON.parse(db.prepare('SELECT data FROM supervisor WHERE singleton=1').get().data)
      check(state.machine===machine,'MACHINE_MISMATCH')
      check(typeof state.state==='string' && Number.isSafeInteger(state.revision))
    }
    if (name==='operations')
      check(db.prepare('SELECT machine FROM operations_identity WHERE singleton=1').get()?.machine===machine)
    if (name==='catalog') check(db.prepare('SELECT 1 FROM changes LIMIT 1').get())
  })
}

// One SQLite write lock serializes startup, including first enrollment. A crash
// that leaves partial stores never authorizes another installation over them.
import { openSettings } from './settings.mjs'

import { canonical } from './operations.mjs'

function seal(key,value,context) {
  const iv=randomBytes(12)
  const cipher=createCipheriv('aes-256-gcm',key,iv)
  cipher.setAAD(Buffer.from(context))
  return Buffer.concat([iv,cipher.update(canonical(value),'utf8'),cipher.final(),cipher.getAuthTag()])
}
function unseal(key,bytes,context) {
  const data=Buffer.from(bytes)
  const cipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12))
  cipher.setAAD(Buffer.from(context))
  cipher.setAuthTag(data.subarray(-16))
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(12,-16)),cipher.final()]))
}
const digestOf=value=>createHash('sha256').update(canonical(value)).digest('hex')

export function openState(stateDir,machine,initialize,writeWitnessPath) {
  mkdirSync(stateDir,{recursive:true,mode:0o700})
  const dir = inspect(stateDir)
  check(dir.isDirectory() && owned(dir) && (!process.getuid || !(dir.mode & 0o077n)),'UNSAFE_STATE')
  const root = realpathSync(stateDir)
  const path = name=>join(root,name+'.sqlite')
  const all = [...names,'continuity']
  const files = all.flatMap(name=>suffixes.map(suffix=>path(name)+suffix))
  const requested=writeWitnessPath??(root+'.write-witness.sqlite')
  check(typeof requested==='string' && isAbsolute(requested),'INVALID_CONFIG')
  const anchor=join(realpathSync(dirname(requested)),basename(requested))
  const distance=relative(root,anchor)
  check(distance==='..' || distance.startsWith('..'+sep) || isAbsolute(distance),'INVALID_CONFIG')
  files.push(...suffixes.map(suffix=>anchor+suffix))
  for (const file of files) {
    const stat = inspect(file)
    check(!stat || (stat.isFile() && owned(stat) && stat.nlink===1n),'UNSAFE_STATE')
  }
  // The scheduler validates its auxiliary lock separately. Keep all its paths protected.
  files.push(...suffixes.map(suffix=>jobSchedulerPath(path('operations'))+suffix))
  files.push(...suffixes.map(suffix=>path('transfers')+suffix))
  const marker = path('continuity')
  const ids = new Map()
  const fileId = file=>identity(inspect(file))
  function assertPresent() {
    for (const [file,id] of ids) {
      const stat = inspect(file)
      check(stat?.size>0n && identity(stat)===id)
    }
  }
  function protectedPath(candidate) {
    if (files.some(file=>relative(file,candidate)==='')) return true
    const id = fileId(candidate)
    return id!==undefined && files.some(file=>fileId(file)===id)
  }
  let db,external
  try {
    // Observe the marker last: a simultaneous first startup creates it before any stores.
    const partial = ['operations','catalog'].some(name=>suffixes.some(suffix=>inspect(path(name)+suffix)))
    if (!inspect(marker)) check(!partial)
    db = new DatabaseSync(marker,{timeout:5000})
    db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
    ids.set(marker,fileId(marker))
    const installed = db.prepare("SELECT 1 FROM sqlite_master WHERE name='installation'").get()
    if (installed) {
      const row = db.prepare('SELECT * FROM installation WHERE singleton=1').get()
      check(row && row.file===ids.get(marker))
      check(row.machine===machine,'MACHINE_MISMATCH')
      const stores = db.prepare('SELECT * FROM stores').all()
      check(stores.length===names.length)
      for (const name of names) {
        const entry = stores.find(r=>r.name===name)
        check(entry?.token && entry.file)
        ids.set(path(name),entry.file)
      }
      assertPresent()
      for (const entry of stores) verify(path(entry.name),entry.name,machine,entry.token)
    } else {
      for (const name of names) {
        if (name==='incidents' && inspect(path(name))) verify(path(name),name,machine,null)
        else check(!suffixes.some(suffix=>inspect(path(name)+suffix)))
      }
      db.exec(`CREATE TABLE installation(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        machine TEXT NOT NULL,file TEXT NOT NULL) STRICT;
        CREATE TABLE stores(name TEXT PRIMARY KEY,file TEXT NOT NULL,token TEXT UNIQUE NOT NULL) STRICT;
        CREATE TABLE claims(operationId TEXT PRIMARY KEY,digest TEXT NOT NULL) STRICT`)
      db.prepare('INSERT INTO installation VALUES(1,?,?)').run(machine,ids.get(marker))
    }
    // This journal is independent of the operations ledger. A successful INSERT
    // is committed before dispatch, even if the process dies before the ledger claim.
    const lookup = db.prepare('SELECT digest FROM claims WHERE operationId=?')
    const claim = db.prepare('INSERT INTO claims VALUES(?,?)')
    db.exec('CREATE TABLE IF NOT EXISTS write_anchor(token TEXT PRIMARY KEY,file TEXT NOT NULL,path TEXT NOT NULL,key BLOB NOT NULL) STRICT')
    if (!installed) {
      check(!inspect(anchor),'STATE_DISCONTINUITY')
      closeSync(openSync(anchor,'wx',0o600))
      external=new DatabaseSync(anchor,{timeout:5000})
      const token=randomUUID()
      external.exec(`PRAGMA synchronous=FULL;
        CREATE TABLE writer(token TEXT PRIMARY KEY, generation INTEGER NOT NULL) STRICT;
        CREATE TABLE effects(id TEXT PRIMARY KEY,digest TEXT NOT NULL,input BLOB NOT NULL,outcome BLOB) STRICT`)
      external.prepare('INSERT INTO writer VALUES(?,1)').run(token)
      db.prepare('INSERT INTO write_anchor VALUES(?,?,?,?)').run(token,fileId(anchor),anchor,randomBytes(32))
    }
    const binding=db.prepare('SELECT * FROM write_anchor').get()
    const bound=binding && binding.path===anchor && binding.file===fileId(anchor)
    if (binding && !bound) files.push(...suffixes.map(suffix=>binding.path+suffix))
    if (bound && !external) external=new DatabaseSync(anchor,{timeout:5000})
    const writer=()=>external?.prepare('SELECT generation FROM writer WHERE token=?').get(binding.token)
    let generation=writer()?.generation
    const guard=()=>{
      assertPresent()
      check(bound && generation && binding.file===fileId(anchor),'RECONCILIATION_REQUIRED')
      check(writer()?.generation===generation,'STALE_WRITER')
    }
    function locked(fn) {
      guard()
      external.exec('BEGIN IMMEDIATE')
      try {
        guard()
        const value=fn()
        external.exec('COMMIT')
        return value
      } catch (e) {
        if (external.isTransaction) external.exec('ROLLBACK')
        throw e
      }
    }
    const effect=id=>external?.prepare('SELECT * FROM effects WHERE id=?').get(id)
    function inspectClaim(id,ops) {
      const entry=effect(id), receipt=ops.status(id)
      check(entry && receipt && entry.digest===receipt.digest && entry.digest===lookup.get(id)?.digest,'OPERATION_UNKNOWN')
      const intent=unseal(binding.key,entry.input,entry.digest)
      const {request}=intent
      check(digestOf(request)===entry.digest && id===request.operationId &&
        ['target','owner','tool','revision'].every(k=>receipt[k]===request[k]),'OPERATION_UNKNOWN')
      check(receipt.createdAt===intent.createdAt,'OPERATION_UNKNOWN')
      const saved=entry.outcome && unseal(binding.key,entry.outcome,entry.digest+'/outcome')
      const outcome=saved?.value
      if (receipt.state==='COMPLETED') check(outcome && saved.completedAt===receipt.completedAt &&
        canonical(outcome)===canonical(receipt.result),'OPERATION_UNKNOWN')
      return {receipt,intent,outcome}
    }
    function verifyHistory(ops) {
      const entries=external.prepare('SELECT id FROM effects').all()
      check(entries.length===ops.count() && entries.length===db.prepare('SELECT count(*) AS n FROM claims').get().n,
        'RECONCILIATION_REQUIRED')
      for (const {id} of entries) {
        const {receipt}=inspectClaim(id,ops)
        check(receipt.state==='COMPLETED','RECONCILIATION_REQUIRED')
      }
    }
    const providerMac=(digest,result)=>createHmac('sha256',binding.key)
      .update(canonical(['provider receipt v1',digest,result])).digest('hex')
    // Bind the transfer store to this installation independently of operations.
    // A durable replacement fence outlives both the link and the enrollment transaction.
    const transferFile=path('transfers')
    const hasTransferTable=()=>external?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transfer_guard'").get()
    const transferRecord=()=>hasTransferTable() && external.prepare('SELECT * FROM transfer_guard WHERE singleton=1').get()
    const verifyFile=record=>{
      const stat=inspect(transferFile)
      check(record && stat?.isFile() && stat.nlink===1n && stat.size>0n &&
        identity(stat)===record.file,'RECONCILIATION_REQUIRED')
    }
    function openTransferStore(open) {
      return locked(()=>{
        external.exec(`CREATE TABLE IF NOT EXISTS transfer_guard(
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),file TEXT NOT NULL,
          local_pin TEXT,peer_pin TEXT,pending TEXT,held TEXT NOT NULL) STRICT`)
        const record=transferRecord()
        if(record)verifyFile(record)
        else check(!suffixes.some(s=>inspect(transferFile+s)),'RECONCILIATION_REQUIRED')
        const store=open(transferFile)
        try{
          if(!record)external.prepare('INSERT INTO transfer_guard VALUES(1,?,NULL,NULL,NULL,?)')
            .run(fileId(transferFile),store.heldDigest())
          verifyFile(transferRecord())
          return store
        }catch(e){store.close();throw e}
      })
    }
    function holdTransfers(store,local,peer){
      const record=transferRecord()
      verifyFile(record)
      check(!record.pending || record.pending===peer,'RECONCILIATION_REQUIRED')
      const digest=store.heldDigest()
      check(record.held===digest || record.pending,'RECONCILIATION_REQUIRED')
      external.prepare('UPDATE transfer_guard SET pending=? WHERE singleton=1').run(peer)
    }
    function reconcileTransfers(store,local,peer){
      const record=transferRecord()
      verifyFile(record)
      const intended=record.pending??peer
      check(record.pending || record.held===store.heldDigest(),'RECONCILIATION_REQUIRED')
      store.holdStaleEnrollment({localPin:local,peerPin:intended})
      const held=store.heldDigest()
      if(intended!==peer){
        external.prepare('UPDATE transfer_guard SET held=? WHERE singleton=1').run(held)
        return false
      }
      external.prepare('UPDATE transfer_guard SET local_pin=?,peer_pin=?,pending=NULL,held=? WHERE singleton=1')
        .run(local,peer,held)
      return true
    }
    const witness = {
      hasTransfers:()=>!!transferRecord() || !!inspect(transferFile),
      openTransferStore,
      prepareReplacement:(store,local,peer)=>locked(()=>holdTransfers(store,local,peer)),
      reconcileTransfers:(store,local,peer)=>locked(()=>reconcileTransfers(store,local,peer)),
      transferAction:(local,peer,fn)=>locked(()=>{
        const record=transferRecord()
        verifyFile(record)
        check(!record.pending && record.local_pin===local && record.peer_pin===peer,'RECONCILIATION_REQUIRED')
        return fn()
      }),
      assertWritable:guard,
      sign:providerMac,
      verify:(digest,result,mac)=>typeof mac==='string' && /^[a-f0-9]{64}$/.test(mac) &&
        timingSafeEqual(Buffer.from(mac,'hex'),Buffer.from(providerMac(digest,result),'hex')),
      digest:id=>lookup.get(id)?.digest,
      has:id=>!!effect(id),
      inspect:(id,ops)=>{guard();return inspectClaim(id,ops)},
      reserve:(request,handler,ops,observe)=>locked(()=>{
        const id=request.operationId
        if (effect(id)) return false
        verifyHistory(ops)
        const digest=ops.digest(request)
        const intent={request,handler,createdAt:new Date().toISOString(),precondition:observe(),nonce:randomBytes(16).toString('hex')}
        external.prepare('INSERT INTO effects VALUES(?,?,?,NULL)').run(id,digest,seal(binding.key,intent,digest))
        claim.run(id,digest)
        return intent.createdAt
      }),
      seal:(id,digest,value,completedAt)=>locked(()=>{
        const entry=effect(id)
        check(entry?.digest===digest,'OPERATION_UNKNOWN')
        const context=digest+'/outcome'
        if (entry.outcome) {
          const saved=unseal(binding.key,entry.outcome,context)
          check(canonical(saved.value)===canonical(value),'OPERATION_UNKNOWN')
          return saved.completedAt
        }
        external.prepare('UPDATE effects SET outcome=? WHERE id=?').run(seal(binding.key,{value,completedAt},context),id)
        return completedAt
      }),
      dispatch:(id,ops,invoke)=>locked(()=>{
        const {intent,receipt,outcome}=inspectClaim(id,ops)
        check(receipt.state==='UNKNOWN' && !outcome,'OPERATION_UNKNOWN')
        return invoke(intent)
      }),
      fence:ops=>{const next=locked(()=>{
        verifyHistory(ops)
        return external.prepare('UPDATE writer SET generation=generation+1 WHERE token=? RETURNING generation')
          .get(binding.token).generation
      });generation=next;return next},
      close:()=>{external?.close();db.close()}
    }
    const settings = openSettings(db,machine,assertPresent)
    const result = initialize(path,witness)
    if (!installed) {
      for (const name of names) {
        const token = randomUUID()
        const file = path(name)
        queryStore(file,store=>{
          store.exec(`PRAGMA synchronous=FULL;
            CREATE TABLE twin_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
            name TEXT NOT NULL,token TEXT NOT NULL) STRICT`)
          store.prepare('INSERT INTO twin_identity VALUES(1,?,?)').run(name,token)
        },false)
        ids.set(file,fileId(file))
        db.prepare('INSERT INTO stores VALUES(?,?,?)').run(name,ids.get(file),token)
      }
    }
    db.exec('COMMIT')
    assertPresent()
    return {...result,assertPresent,protectedPath,protectedFiles:[...files],witness,settings}
  } catch (error) {
    external?.close()
    db?.close()
    if (error.code==='ERR_SQLITE_ERROR' || error instanceof SyntaxError) check(false)
    throw error
  }
}
