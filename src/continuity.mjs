import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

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

export function openState(stateDir,machine,initialize) {
  mkdirSync(stateDir,{recursive:true,mode:0o700})
  const dir = inspect(stateDir)
  check(dir.isDirectory() && owned(dir) && (!process.getuid || !(dir.mode & 0o077n)),'UNSAFE_STATE')
  const root = realpathSync(stateDir)
  const path = name=>join(root,name+'.sqlite')
  const all = [...names,'continuity']
  const files = all.flatMap(name=>suffixes.map(suffix=>path(name)+suffix))
  for (const file of files) {
    const stat = inspect(file)
    check(!stat || (stat.isFile() && owned(stat) && stat.nlink===1n),'UNSAFE_STATE')
  }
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
  let db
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
    const claim = db.prepare('INSERT INTO claims VALUES(?,?) ON CONFLICT(operationId) DO NOTHING')
    const witness = {
      digest:id=>lookup.get(id)?.digest,
      reserve:(id,digest)=>claim.run(id,digest).changes===1,
      close:()=>db.close()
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
    return {...result,assertPresent,protectedPath,witness,settings}
  } catch (error) {
    db?.close()
    if (error.code==='ERR_SQLITE_ERROR' || error instanceof SyntaxError) check(false)
    throw error
  }
}
