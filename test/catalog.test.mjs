import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { Catalog } from '../src/catalog.mjs'

const tool = { id:'files.read', title:'Read file', description:'Inspect text files', handler:'files.read' }
const other = { ...tool, id:'files.hash', title:'Hash file', handler:'files.hash' }
const handlers = [tool.handler, other.handler]

function stores(t) {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-'))
  const handles = []
  t.after(() => {
    for (const handle of handles.reverse()) handle.close()
    rmSync(dir, {recursive:true, force:true})
  })
  const path = machine => join(dir, machine + '.sqlite')
  function open(machine) {
    const db = new Catalog(path(machine), machine, handlers)
    handles.push(db)
    return db
  }
  return { a:open('Atlas-7'), b:open('Borealis_2'), open, file:path('Atlas-7'), peerFile:path('Borealis_2') }
}
const send = (a,b) => b.merge(JSON.parse(JSON.stringify(a.exportChanges())))
const rejects = (fn,code) => assert.throws(fn, {code})

test('durable WAL, revision checks, rebuildable FTS5, ranked enabled results', t => {
  const {a,open,file} = stores(t)
  const created = a.put(tool)
  assert.deepEqual(created, {...tool,revision:created.revision, enabled:true, deleted:false, conflict:false})
  assert.match(created.revision, /^[a-f0-9]{64}$/)
  rejects(() => a.put(tool), 'STALE_REVISION')
  for (let i=0;i<4;i++) a.put({...other,id:'files.hash_'+i})
  assert.equal(a.search('files').length,3)
  assert.equal(a.search('files.read',1)[0].id,tool.id)
  const disabled = a.setEnabled(tool.id,false,created.revision)
  assert.equal(disabled.enabled,false)
  assert.deepEqual(a.search('read'),[])
  assert.equal(a.list().length,5)
  rejects(() => a.remove(tool.id,created.revision), 'STALE_REVISION')
  const edited = a.put({...tool,title:'Read document'},disabled.revision)
  assert.equal(edited.enabled,false)
  a.close()
  const raw = new DatabaseSync(file)
  assert.equal(raw.prepare('PRAGMA journal_mode').get().journal_mode,'wal')
  assert.ok(raw.prepare("SELECT 1 FROM sqlite_master WHERE sql LIKE '%USING fts5%'").get())
  raw.exec('DROP TABLE discovery')
  raw.close()
  const reopened = open('Atlas-7')
  assert.deepEqual(reopened.get(tool.id),edited)
  const enabled = reopened.setEnabled(tool.id,true,edited.revision)
  reopened.rebuildIndex()
  assert.deepEqual(reopened.search('docu'),[enabled])
})

test('independent offline edits, same seed, tags and schemas converge and replay', t => {
  const {a,b} = stores(t)
  const schema = {type:'object',properties:{path:{type:'string'}},required:['path']}
  const seeded = {...tool,tags:['inspect','filesystem'], inputSchema:schema}
  const first = a.put(seeded)
  assert.deepEqual(b.put({...seeded,inputSchema:{required:['path'],properties:schema.properties,type:'object'}}),first)
  a.put(other)
  b.setEnabled(tool.id,false,first.revision)
  send(a,b)
  send(b,a)
  assert.deepEqual(a.list(),b.list())
  assert.equal(a.get(tool.id).enabled,false)
  assert.deepEqual(a.get(tool.id).inputSchema,schema)
  b.setEnabled(tool.id,true,b.get(tool.id).revision)
  send(b,a)
  assert.equal(a.search('filesystem')[0].id,tool.id)
  const stable = a.exportChanges()
  send(b,a)
  assert.deepEqual(a.exportChanges(),stable)
  assert.deepEqual(stable,b.exportChanges())
})

test('concurrent edits stay quarantined through restart and until explicit resolution', t => {
  const {a,b,open} = stores(t)
  const seed = a.put(tool)
  send(a,b)
  a.put({...tool,title:'One'},seed.revision)
  b.put({...tool,title:'Two'},seed.revision)
  const older = b.exportChanges()
  send(b,a)
  send(a,b)
  const conflict = a.get(tool.id)
  assert.deepEqual(b.list(),[conflict])
  assert.equal(conflict.conflict,true)
  assert.equal(conflict.enabled,false)
  assert.deepEqual(b.search('files'),[])
  rejects(() => a.setEnabled(tool.id,true,conflict.revision),'CONFLICT')
  rejects(() => a.put(tool,conflict.revision),'CONFLICT')
  rejects(() => a.resolve(tool.id,seed.revision,tool),'STALE_REVISION')
  rejects(() => b.resolve(tool.id,conflict.revision,other),'INVALID_DEFINITION')
  b.close()
  const restored = open('Borealis_2')
  assert.deepEqual(restored.get(tool.id),conflict)
  const result = restored.resolve(tool.id,conflict.revision,tool)
  assert.equal(result.conflict,false)
  send(restored,a)
  a.merge(older)
  assert.deepEqual(a.search('read'),[result])
  assert.deepEqual(a.exportChanges(),restored.exportChanges())
})

test('deletion blocks stale replay and quarantines a concurrent offline edit', t => {
  const {a,b,open} = stores(t)
  const seed = a.put(tool)
  send(a,b)
  const before = a.exportChanges()
  const removed = a.remove(tool.id,seed.revision)
  a.merge(before)
  assert.equal(removed.deleted,true)
  assert.deepEqual(a.get(tool.id),removed)
  assert.deepEqual(a.list(),[])
  rejects(() => a.put(tool,removed.revision),'DELETED')
  rejects(() => a.setEnabled(tool.id,true,removed.revision),'DELETED')
  b.put({...tool,title:'Offline'},seed.revision)
  const edit = b.exportChanges()
  send(b,a)
  send(a,b)
  const collision = b.get(tool.id)
  assert.equal(collision.conflict,true)
  assert.equal(collision.enabled,false)
  assert.deepEqual(a.list(),[collision])
  assert.deepEqual(b.list(),[collision])
  assert.equal(b.exportManifest(),'')
  b.rebuildIndex()
  assert.deepEqual(b.search('files'),[])
  assert.deepEqual(b.search('offline'),[])
  const deleted = b.resolve(tool.id,collision.revision,null)
  send(b,a)
  a.close()
  const recovered = open('Atlas-7')
  recovered.merge(edit)
  recovered.merge(before)
  assert.deepEqual(recovered.get(tool.id),deleted)
  assert.deepEqual(recovered.list(),[])
  assert.deepEqual(recovered.search('file'),[])
})

test('branch inspection exposes both choices and only a current conflict token can settle them', t => {
  const {a,b,open} = stores(t)
  assert.deepEqual(a.branches(tool.id),[])
  rejects(() => a.branches('Bad.id'),'INVALID_ID')
  const seed = a.put(tool)
  send(a,b)
  const removal = a.remove(tool.id,seed.revision)
  const edit = b.put({...tool,title:'Offline edit',tags:['custom']},seed.revision)
  const stale = a.exportChanges()
  send(a,b)
  send(b,a)
  const expected = [removal,edit].sort((x,y) => x.revision.localeCompare(y.revision))
  assert.deepEqual(a.branches(tool.id),expected)
  b.close()
  const restored = open('Borealis_2')
  const branches = restored.branches(tool.id)
  assert.deepEqual(branches,expected)
  const {revision,enabled,deleted,conflict,...definition} = branches.find(row => !row.deleted)
  rejects(() => restored.resolve(tool.id,revision,definition),'STALE_REVISION')
  const token = restored.get(tool.id).revision
  assert.deepEqual(restored.inspect(tool.id,token),restored.get(tool.id))
  assert.deepEqual(restored.inspect(tool.id,edit.revision),edit)
  const result = restored.resolve(tool.id,token,definition)
  send(restored,a)
  a.merge(stale)
  assert.deepEqual(a.branches(tool.id),[result])
  assert.deepEqual(a.search('custom'),[result])
  assert.deepEqual(a.exportChanges(),restored.exportChanges())
})

test('choosing the disabled branch keeps it disabled across sync, replay and restart', t => {
  const {a,b,open} = stores(t)
  const seed = a.put(tool)
  send(a,b)
  a.setEnabled(tool.id,false,seed.revision)
  b.put({...tool,title:'Updated'},seed.revision)
  send(a,b)
  send(b,a)
  const stale = a.exportChanges()
  const token = b.get(tool.id).revision
  const {revision,enabled,deleted,conflict,...definition} = b.branches(tool.id).find(row => !row.enabled)
  rejects(() => b.resolve(tool.id,token,definition,'false'),'INVALID_ENABLED')
  assert.deepEqual(b.exportChanges(),stale)
  const resolved = b.resolve(tool.id,token,definition,enabled)
  assert.deepEqual(resolved,{...tool,revision:resolved.revision,enabled:false,conflict:false,deleted:false})
  send(b,a)
  a.merge(stale)
  a.close()
  const restored = open('Atlas-7')
  send(restored,b)
  assert.deepEqual(restored.exportChanges(),b.exportChanges())
  for (const db of [restored,b]) {
    assert.deepEqual(db.list(),[resolved])
    assert.deepEqual(db.search('files'),[])
    assert.deepEqual(db.branches(tool.id),[resolved])
    assert.match(db.exportManifest(),/^# /)
  }
})

test('bad or incomplete exchange never commits a valid prefix', t => {
  const {a,b} = stores(t)
  a.put(other)
  const original = a.put(tool)
  a.setEnabled(tool.id,false,original.revision)
  const good = a.exportChanges()
  const before = b.exportChanges()
  for (const bad of [null,[],{...good,unknown:true},{...good,changes:good.changes.slice(1)}, {...good,changes:[...good.changes,null]}]) {
    rejects(() => b.merge(bad),'INVALID_IMPORT')
    assert.deepEqual(b.exportChanges(),before)
  }
  const orphan = structuredClone(good)
  orphan.changes = orphan.changes.filter(x=>x.revision!==original.revision)
  orphan.digest = createHash('sha256').update(JSON.stringify(orphan.changes)).digest('hex')
  rejects(() => b.merge(orphan),'INVALID_IMPORT')
  assert.deepEqual(b.list(),[])
  send(a,b)
  assert.deepEqual(b.list(),a.list())
})

test('strict input and handler allowlist, safe literal FTS syntax', t => {
  const {a} = stores(t)
  rejects(() => new Catalog(':memory:','bad/id',handlers),'INVALID_MACHINE')
  for (const bad of [null, {...tool,handler:'exec'}, {...tool,extra:true}, {...tool,title:''}, {...tool,id:'Bad.id'},
      {...tool,id:'x..y'}, {...tool,id:'x.2y'}, {...tool,tags:['']}, {...tool,inputSchema:[]},
      {...tool,inputSchema:{type:'not-a-type'}}, {...tool,inputSchema:{nested:Infinity}}]) {
    rejects(() => a.put(bad),'INVALID_DEFINITION')
  }
  assert.equal(a.get(tool.id),null)
  const row = a.put(tool)
  rejects(() => a.setEnabled(tool.id,'false',row.revision),'INVALID_ENABLED')
  rejects(() => a.remove(tool.id),'STALE_REVISION')
  rejects(() => a.search('files',0),'INVALID_QUERY')
  rejects(() => a.search(null),'INVALID_QUERY')
  assert.deepEqual(a.search('") ** + OR - :'),[])
  assert.deepEqual(a.get(tool.id),row)
})

test('manifest only changes comment state, requires complete current contents',t=>{
  const {a,b} = stores(t)
  a.put(tool)
  a.put(other)
  const original = a.exportManifest()
  const disabled = original.replace(/^.*"files.read".*$/m,'# $&')
  assert.notEqual(original,disabled)
  rejects(() => a.applyManifest(disabled.split('\n')[0]),'INVALID_MANIFEST')
  rejects(() => a.applyManifest(disabled.replace('Hash file','Read file')),'INVALID_MANIFEST')
  assert.equal(a.exportManifest(),original)
  a.applyManifest(disabled)
  assert.equal(a.get(tool.id).enabled,false)
  assert.equal(a.get(other.id).enabled,true)
  send(a,b)
  assert.equal(b.get(tool.id).enabled,false)
  rejects(() => a.applyManifest(original),'INVALID_MANIFEST')
  a.applyManifest(a.exportManifest().replace(/^# /m,''))
  assert.equal(a.get(tool.id).enabled,true)
})

test('a checksummed import cannot use a deleted parent and its ancestor as a conflict', t => {
  const {a,b} = stores(t)
  const seed = a.put(tool)
  const tombstone = a.remove(tool.id,seed.revision)
  send(a,b)
  const before = b.exportChanges()
  const packet = a.exportChanges()
  const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex')
  const body = {parents:[seed.revision,tombstone.revision].sort(),definition:tool,enabled:true,deleted:false}
  packet.changes.push({revision:hash(body),...body})
  packet.digest = hash(packet.changes)
  rejects(() => b.merge(packet),'INVALID_IMPORT')
  assert.deepEqual(b.exportChanges(),before)
})

test('draft validation, revision history and diffs cover schema, tags and tombstones', t => {
  const {a,open} = stores(t)
  const first = a.put(tool)
  const draft = {...tool,title:'Read a document',tags:['review','document'],inputSchema:{
    type:'object',properties:{path:{type:'string'},options:{type:'array',items:{type:'integer'}}},
    required:['path'],additionalProperties:false
  }}
  const clean = a.testDefinition(draft)
  assert.deepEqual(clean,{...draft,tags:['document','review']})
  assert.deepEqual(a.get(tool.id),first)
  assert.equal(a.diff(tool.id,null,draft).changes.length,5)
  const changes = [
    {field:'title',before:tool.title,after:draft.title},
    {field:'tags',before:null,after:clean.tags},
    {field:'inputSchema',before:null,after:clean.inputSchema}
  ]
  assert.deepEqual(a.diff(tool.id,first.revision,draft),{
    beforeRevision:first.revision,afterRevision:null,changes
  })
  const edited = a.put(draft,first.revision)
  const removed = a.remove(tool.id,edited.revision)
  a.close()
  const reopened = open('Atlas-7')
  assert.deepEqual(reopened.history(tool.id,{limit:1}),{
    items:[{revision:removed.revision,parents:[edited.revision],enabled:false,deleted:true}],
    nextOffset:1
  })
  const next = reopened.history(tool.id,{limit:2,offset:1})
  assert.deepEqual(next.items.map(item=>item.revision),[edited.revision,first.revision])
  assert.equal(next.nextOffset,null)
  assert.deepEqual(reopened.inspect(tool.id),removed)
  assert.deepEqual(reopened.inspect(tool.id,first.revision),first)
  assert.equal(reopened.inspect(other.id,first.revision),null)
  assert.deepEqual(reopened.diff(tool.id,first.revision,edited.revision),{
    beforeRevision:first.revision,afterRevision:edited.revision,changes
  })
  assert.deepEqual(reopened.diff(tool.id,edited.revision,removed.revision).changes,[
    {field:'enabled',before:true,after:false},{field:'deleted',before:false,after:true}
  ])
  rejects(() => reopened.history(tool.id,{limit:51}),'INVALID_PAGE')
  rejects(() => reopened.diff(tool.id,'x',draft),'INVALID_REVISION')
  rejects(() => reopened.diff(other.id,first.revision,draft),'REVISION_NOT_FOUND')
  rejects(() => reopened.diff(tool.id,first.revision,other),'INVALID_DEFINITION')
  rejects(() => reopened.testDefinition({...draft,handler:'shell.exec'}),'INVALID_DEFINITION')
})

test('editor manifest comments are scoped, revision-checked and share the receipt transaction', t => {
  const {a,open} = stores(t)
  const original = a.put(tool)
  const protectedRow = a.put(other)
  const protectedIds = new Set([other.id])
  const base = a.editorManifest(protectedIds)
  assert.equal(base.manifest.split('\n').length,1)
  assert.equal(JSON.parse(base.manifest).id,tool.id)
  const commented = '# ' + base.manifest
  assert.deepEqual(a.previewEditorManifest(commented,protectedIds),{
    revision:base.revision,changes:[{id:tool.id,before:true,after:false}]
  })
  const before = a.exportChanges()
  for (const input of ['',a.exportManifest(),commented.replace(tool.title,'different title')]) {
    rejects(() => a.applyEditorManifest(input,base.revision,protectedIds),'INVALID_MANIFEST')
    assert.deepEqual(a.exportChanges(),before)
  }
  rejects(() => a.previewEditorManifest('é'.repeat(1024*1024+1),protectedIds),'MANIFEST_TOO_LARGE')
  assert.throws(() => a.withClaim('failed',()=>{throw new Error('test signer failed')},
    () => a.applyEditorManifest(commented,base.revision,protectedIds)),/test signer failed/)
  assert.deepEqual(a.search('read'),[original])
  assert.deepEqual(a.exportChanges(),before)
  assert.equal(a.receipt('failed',()=>true),undefined)

  const result = a.withClaim('comment',JSON.stringify,
    () => a.applyEditorManifest(commented,base.revision,protectedIds))
  assert.deepEqual(result,{changed:1})
  assert.deepEqual(a.search('read'),[])
  assert.deepEqual(a.get(other.id),protectedRow)
  rejects(() => a.applyEditorManifest(commented,base.revision,protectedIds),'STALE_REVISION')

  a.close()
  const reopened = open('Atlas-7')
  const verify = (value,mac) => JSON.stringify(value) === mac
  assert.deepEqual(reopened.receipt('comment',verify),result)
  assert.deepEqual(reopened.search('read'),[])
  const disabled = reopened.editorManifest(protectedIds)
  assert.equal(disabled.manifest.slice(0,2),'# ')
  assert.deepEqual(reopened.applyEditorManifest(disabled.manifest.slice(2),disabled.revision,protectedIds),{changed:1})
  assert.equal(reopened.search('read')[0].id,tool.id)
})

test('checksummed invalid definitions preserve existing history and the search index', t => {
  const {a,b} = stores(t)
  a.put(other)
  const existing = b.put(tool)
  const before = b.exportChanges()
  const source = a.exportChanges()
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  for (const invalid of [
    {id:tool.id,title:tool.title,handler:tool.handler},
    {...tool,handler:'shell.exec'},
    {...tool,inputSchema:{properties:{path:{type:'invalid'}},type:'object'}},
    {...tool,inputSchema:{properties:{path:4},type:'object'}},
  ]) {
    const body = {parents:[],definition:invalid,enabled:true,deleted:false}
    const changes = [...source.changes,{revision:hash(body),...body}]
    rejects(() => b.merge({version:1,changes,digest:hash(changes)}),'INVALID_IMPORT')
    assert.deepEqual(b.exportChanges(),before)
    assert.deepEqual(b.search('read'),[existing])
    assert.deepEqual(b.search('hash'),[])
  }
  assert.equal(send(a,b),1)
  assert.equal(b.search('hash')[0].id,other.id)
})

test('1,024-definition fixture keeps ranked parity after rebuild and an interrupted WAL rebuild',
  {timeout:20000}, async t => {
    let cleanupWorker
    let raw
    t.after(async () => {
      try { await cleanupWorker?.() }
      finally { if (raw?.isOpen) raw.close() }
    })
    const {a,b,open,file,peerFile} = stores(t)
    const count = 1024
    const fixture = Array.from({length:count},(_,i)=>({
      id:'files.fixture_'+String(i).padStart(4,'0'),
      title:['Legacyneedle','Disabledneedle','Retiredneedle','Quarantinedneedle'][i] ?? 'Fixture archive',
      description:'Known fixture catalog record',handler:handlers[i%handlers.length],
      tags:['quartz',i===0?'référence':'fixture']
    }))
    const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    const seeded = fixture.map(entry => {
      const body = {parents:[],definition:a.testDefinition(entry),enabled:true,deleted:false}
      return {revision:hash(body),...body}
    })
    assert.equal(a.merge({version:1,changes:seeded,digest:hash(seeded)}),count)
    assert.equal(send(a,b),count)
    const ready = a.put({...fixture[0],title:'Readyneedle'},seeded[0].revision)
    a.setEnabled(fixture[1].id,false,seeded[1].revision)
    a.remove(fixture[2].id,seeded[2].revision)
    a.put({...fixture[3],title:'Quarantinedneedle A'},seeded[3].revision)
    b.put({...fixture[3],title:'Quarantinedneedle B'},seeded[3].revision)
    send(b,a)
    send(a,b)
    const expectedCount = count-3
    const queries = ['readyneedle','fixture','quar','référence','legacyneedle',
      'disabledneedle','retiredneedle','quarantinedneedle']
    const results = db => queries.map(query=>db.search(query))
    const startQuery = performance.now()
    const baseline = results(a)
    const queryMs = performance.now()-startQuery
    assert.deepEqual(baseline[0],[ready])
    assert.equal(baseline[1].length,3)
    assert.equal(baseline[2].length,3)
    assert.deepEqual(baseline[3],[ready])
    assert.deepEqual(baseline.slice(4),[[],[],[],[]])
    assert.deepEqual(results(b),baseline)
    const history = a.exportChanges()
    assert.deepEqual(b.exportChanges(),history)

    const startRebuild = performance.now()
    a.rebuildIndex()
    const rebuildMs = performance.now()-startRebuild
    const startRebuiltQuery = performance.now()
    const rebuilt = results(a)
    const rebuiltQueryMs = performance.now()-startRebuiltQuery
    assert.deepEqual(rebuilt,baseline)
    assert.deepEqual(a.exportChanges(),history)
    raw = new DatabaseSync(file)
    try {
      const otherRaw = new DatabaseSync(peerFile)
      try {
        for (const db of [raw,otherRaw]) {
          assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal')
          assert.equal(db.prepare('SELECT count(*) AS count FROM discovery').get().count,expectedCount)
        }
      } finally { otherRaw.close() }

      // Leave a committed stale index on one twin. Interrupt the real startup
      // rebuild after it inserts all rows and before it can commit.
      raw.prepare('DELETE FROM discovery WHERE tool=?').run(ready.id)
      assert.deepEqual(a.search('readyneedle'),[])
      assert.deepEqual(b.search('readyneedle'),[ready])
      const catalogUrl = new URL('../src/catalog.mjs',import.meta.url).href
      const source = [
        "import { writeSync } from 'node:fs'",
        "import { DatabaseSync } from 'node:sqlite'",
        'const exec = DatabaseSync.prototype.exec',
        "DatabaseSync.prototype.exec = function (sql) {",
        "  if (sql === 'COMMIT') {",
        "    const {count} = this.prepare('SELECT count(*) AS count FROM discovery').get()",
        "    writeSync(1,String(count)+'\\n')",
        "    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0)",
        "  }",
        "  return exec.call(this,sql)",
        "}",
        'const {Catalog} = await import('+JSON.stringify(catalogUrl)+')',
        'new Catalog(process.argv[1],process.argv[2],process.argv.slice(3))'
      ].join('\n')
      const child = spawn(process.execPath,['--input-type=module','--eval',source,file,'Atlas-7',...handlers],
        {stdio:['ignore','pipe','inherit']})
      const closed = once(child,'close')
      cleanupWorker = async () => {
        if (!child.killed && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await closed
      }
      try {
        const observed = await Promise.race([
          once(child.stdout,'data',{signal:t.signal}).then(([buffer])=>buffer.toString('utf8').trim()),
          closed.then(()=>assert.fail('Rebuild worker exited before the commit barrier'))
        ])
        assert.equal(Number(observed),expectedCount)
        assert.equal(raw.prepare('SELECT count(*) AS count FROM discovery').get().count,expectedCount-1)
        assert.ok(child.kill('SIGKILL'))
        const [exitCode,signal] = await closed
        assert.ok(signal === 'SIGKILL' ||
          (process.platform === 'win32' && exitCode !== null && exitCode !== 0))
      } finally {
        await cleanupWorker()
      }
      assert.equal(raw.prepare('SELECT count(*) AS count FROM discovery').get().count,expectedCount-1)
      assert.deepEqual(a.exportChanges(),history)
    } finally { if (raw.isOpen) raw.close() }

    a.close()
    const startRecovery = performance.now()
    const recovered = open('Atlas-7')
    const recoveryMs = performance.now()-startRecovery
    assert.deepEqual(results(recovered),baseline)
    assert.deepEqual(recovered.exportChanges(),history)
    assert.deepEqual(recovered.list(),b.list())
    t.diagnostic('Fixture '+count+' definitions, '+expectedCount+' indexed. '+
      'Eight queries '+queryMs.toFixed(2)+' ms before and '+rebuiltQueryMs.toFixed(2)+' ms after. '+
      'Rebuild '+rebuildMs.toFixed(2)+' ms, '+
      'reopen and recover '+recoveryMs.toFixed(2)+' ms.')
  })
