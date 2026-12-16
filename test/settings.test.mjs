import assert from 'node:assert/strict'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openSettings } from '../src/settings.mjs'
import { Incidents } from '../src/incidents.mjs'
import { startConsole } from '../src/console.mjs'

const machine = 'Atlas-7'

function fixture(t) {
  const folder = resolve('refuse','settings','run-'+randomUUID())
  mkdirSync(folder,{recursive:true})
  const db = new DatabaseSync(join(folder,'continuity.sqlite'))
  t.after(()=>{ db.close(); rmSync(folder,{recursive:true,force:true}) })
  return {db,folder}
}

test('legacy current and last good migrate while preserving revision and API shape',t=>{
  const {db} = fixture(t)
  db.exec('CREATE TABLE preferences (id INTEGER PRIMARY KEY, revision INTEGER, profile TEXT, previous TEXT)')
  const initial={version:1,localName:machine,peerName:'Peer',peerId:'',serverTitle:machine,localSide:'left',compact:false,searchLimit:3}
  db.prepare('INSERT INTO preferences VALUES(1,8,?,?)').run(JSON.stringify({...initial,searchLimit:9}),JSON.stringify(initial))
  const store=openSettings(db,machine,()=>{})
  assert.equal(store.config.current().revision,8)
  assert.equal(store.config.current().values.version,2)
  assert.equal(store.config.current().previous.searchLimit,3)
  assert.equal(JSON.parse(db.prepare('SELECT profile FROM preferences').get().profile).version,2)
  assert.equal(store.current().values.version,1)
  assert.deepEqual(store.save({revision:8,values:{...initial,compact:true}}),{revision:9,values:{...initial,compact:true}})
})

test('preview, validation, review, stable incident pin, export, compare-and-swap and last good',t=>{
  const {db,folder}=fixture(t)
  const {config}=openSettings(db,machine,()=>{})
  const first=config.current()
  const {values}=first
  const candidate={...values,endpoint:'https://example.test/services/v2/mcp_api~',providerRefs:{tunnel:'fixture-marker',oauth:'other-marker'},
    recovery:{steps:values.recovery.steps.slice(0,2)}}
  const change={revision:first.revision,values:candidate,reviewRecovery:false}
  for (const endpoint of [
    'https://name:secret@example.test/mcp', 'https://example.test/a/../mcp',
    'https://example.test/a/./mcp', 'https://example.test/%2e%2e/mcp',
    'https://example.test/mcp?token=fixture', 'https://example.test/mcp#fixture', 'https://example.test/mcp\n'
  ]) assert.throws(()=>config.save({...change,values:{...candidate,endpoint}}),{code:'INVALID_INPUT'})
  assert.throws(()=>config.save({...change,values:{...candidate,providerRefs:{...candidate.providerRefs,tunnel:'name\n'}}}),{code:'INVALID_INPUT'})
  assert.throws(()=>config.save(change),{code:'REVIEW_REQUIRED'})
  const preview=config.preview(change)
  assert.deepEqual(config.current(),first)
  assert.deepEqual(JSON.parse(preview.documents['MCP-Startup.json']),candidate)
  assert.match(preview.documents['MCP-Recovery.md'],/Verify local service/i)

  const incidents=new Incidents(join(folder,'incidents.sqlite'),machine)
  try {
    const outage={service:false,internet:true,peer:true}
    const healthy={...outage,service:true}
    const original=incidents.observe(outage,1)
    const next=config.save({...change,reviewRecovery:true})
    assert.throws(()=>config.save({...change,reviewRecovery:true}),{code:'STALE_REVISION'})
    assert.equal(next.revision,first.revision+1)
    assert.ok(next.notices.some(notice=>/reconnect/i.test(notice)))
    assert.doesNotMatch(JSON.stringify(config.export()),/fixture-marker|other-marker|example.test/)
    assert.throws(()=>config.import({revision:next.revision,document:{...config.export(),providerRefs:candidate.providerRefs},reviewRecovery:true}),{code:'INVALID_INPUT'})
    assert.deepEqual(incidents.current().recoveryProcedure,original.recoveryProcedure)
    for (const at of [2,3,4]) incidents.observe(healthy,at)
    const later=incidents.observe(outage,5)
    assert.notEqual(later.recoveryProcedure.digest,original.recoveryProcedure.digest)
    assert.equal(later.recoveryProcedure.markdown,next.documents['MCP-Recovery.md'])
    assert.deepEqual(incidents.timeline(original.incidentId).at(-1).recoveryProcedure,original.recoveryProcedure)
    const restored=config.restore({revision:next.revision})
    assert.deepEqual(restored.values,first.values)
    assert.deepEqual(config.import({revision:restored.revision,document:{...config.export(),profile:{localSide:'right',compact:true,searchLimit:10}},reviewRecovery:false}).values,
      {...first.values,localSide:'right',compact:true,searchLimit:10})
  } finally { incidents.close() }
})

test('setup, probe and console share reviewed settings and never recreate the missing witness',async t=>{
  const folder=resolve('refuse','settings','setup-'+randomUUID())
  mkdirSync(folder,{recursive:true})
  t.after(()=>rmSync(folder,{recursive:true,force:true}))
  const stateDir=join(folder,'state')
  const witness=join(folder,'write-history.sqlite')
  const profile=join(folder,'MCP-Startup.json')
  const recoveryFile=join(folder,'MCP-Recovery.md')
  const options=['--machine',machine,'--state',stateDir,'--write-witness',witness]
  const run=(entry,...extra)=>spawnSync(process.execPath,['src/'+entry+'.mjs',...options,...extra],
    {encoding:'utf8',timeout:15000})
  const setup=(...extra)=>run('main','--setup',...extra)
  const parse=(run,expected=0)=>{
    assert.equal(run.status,expected,run.stderr)
    return run.stdout && JSON.parse(run.stdout)
  }
  const initial=parse(setup())
  writeFileSync(profile,JSON.stringify({...initial.values,serverTitle:'Configured title',recovery:{steps:['confirm-recovery']}}))
  const draft=parse(setup('--config',profile,'--preview'))
  assert.equal(draft.values.serverTitle,'Configured title')
  assert.equal(parse(setup()).revision,initial.revision)
  assert.match(setup('--config',profile,'--review-recovery').stderr,/REVIEW_REQUIRED/)
  writeFileSync(recoveryFile,'Edited outside review')
  assert.match(setup('--config',profile,'--recovery',recoveryFile,'--review-recovery').stderr,/INVALID_INPUT/)
  writeFileSync(recoveryFile,draft.documents['MCP-Recovery.md'])
  const newer=parse(setup('--config',profile,'--recovery',recoveryFile,'--review-recovery'))
  assert.equal(newer.revision,initial.revision+1)
  assert.equal(parse(run('check')).ok,true)
  const incidents=new Incidents(join(stateDir,'incidents.sqlite'),machine)
  let incident
  try { incident=incidents.observe({service:false,internet:true,peer:true},1) }
  finally { incidents.close() }
  const server=await startConsole({machine,stateDir,writeWitnessPath:witness})
  try {
    const url=new URL(server.url)
    const authorization='Bearer '+url.hash.slice('#token='.length)
    const response=await fetch(url.origin+'/api/config',{headers:{authorization}})
    assert.equal(response.status,200)
    assert.equal((await response.json()).values.serverTitle,'Configured title')
    const status=await fetch(url.origin+'/api/status',{method:'POST',body:'{}',
      headers:{authorization,'content-type':'application/json',origin:url.origin}})
    assert.equal(status.status,200)
    const {heart}=await status.json()
    assert.equal(heart.incidentId,incident.incidentId)
    assert.deepEqual(heart.recoveryProcedure,incident.recoveryProcedure)
    assert.equal(heart.recoveryProcedure.markdown,draft.documents['MCP-Recovery.md'])
  } finally { await server.close() }
  renameSync(witness,join(folder,'unavailable.sqlite'))
  assert.equal(parse(setup()).revision,newer.revision)
  assert.equal(parse(run('check')).ok,true)
  assert.equal(existsSync(witness),false)
  assert.equal(existsSync(stateDir+'.write-witness.sqlite'),false)
})
