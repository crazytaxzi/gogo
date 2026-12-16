import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Incidents } from '../src/incidents.mjs'
import { createApp } from '../src/app.mjs'

const cli = fileURLToPath(new URL('../src/check.mjs',import.meta.url))
function check(status,...args) {
  const run = spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:15000})
  assert.equal(run.status,status,run.stderr)
  const result = JSON.parse(run.stdout)
  assert.equal(result.ok,status===0)
  return result
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'twin check '))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const dir = join(root,'state')
  mkdirSync(dir,{mode:0o700})
  return dir
}

for (const machine of ['Atlas-7','Borealis_2']) test(machine+' verifies a transient child only',t=>{
  const dir = fixture(t)
  const result = check(0,'--machine',machine,'--state',dir)
  assert.equal(result.machine,machine)
  assert.equal(result.scope,'transient-stdio')
  assert.equal(result.platform,process.platform)
  assert.equal(result.incidentState,'SUSPECT')
  assert.equal(new Date(result.checkedAt).toISOString(),result.checkedAt)
  const other = machine==='Atlas-7'?'Borealis_2':'Atlas-7'
  assert.equal(check(1,'--machine',other,'--state',dir).error,'MACHINE_MISMATCH')
})

test('bad configuration fails before opening the app',t=>{
  const dir = fixture(t)
  for (const args of [[],['--state',dir],['--machine','Atlas-7','--state','.'],
    ['--machine','bad/id','--state',dir],['--machine','Atlas-7','--machine','Atlas-7','--state',dir],
    ['--machine','Atlas-7','--state',dir,'--compact']])
    assert.equal(check(1,...args).error,'INVALID_CONFIG')
})

test('repeated checks preserve service failure, hold and independent evidence',t=>{
  const dir = fixture(t)
  const db = new Incidents(join(dir,'incidents.sqlite'),'Atlas-7')
  try {
    const {incidentId,revision} = db.observe({service:false,internet:true,peer:false})
    const held = db.decide({incidentId,revision,decision:'hold'})
    const pending = db.pending()
    for(let i=0;i<2;i++)
      assert.equal(check(0,'--machine','Atlas-7','--state',dir).incidentState,'OPERATOR_HOLD')
    assert.deepEqual(db.current(),held)
    assert.deepEqual(db.pending(),pending)
  } finally { db.close() }
})

test('a disabled system.info prevents success even when the server starts',async t=>{
  const stateDir = fixture(t)
  const machine = 'Atlas-7'
  const app = createApp({machine,stateDir})
  try {
    const {revision} = await app.dispatch('capabilities.describe',{ref:'host.system.info'})
    await app.dispatch('capabilities.run',{ref:'host.catalog.disable',operationId:'disable',target:machine,
      args:{id:'system.info',expectedRevision:revision}})
  } finally { app.close() }
  assert.equal(check(1,'--machine',machine,'--state',stateDir).error,'SYSTEM_INFO_FAILED')
})

test('corrupt storage fails closed without replacement',t=>{
  const dir = fixture(t)
  const file = join(dir,'incidents.sqlite')
  writeFileSync(file,'damaged'.repeat(100))
  check(1,'--machine','Atlas-7','--state',dir)
  assert.equal(readFileSync(file,'utf8'),'damaged'.repeat(100))
})

test('a probe cannot supply the third independent recovery observation',t=>{
  const dir = fixture(t)
  const db = new Incidents(join(dir,'incidents.sqlite'),'Atlas-7')
  try {
    const now = Date.now()
    const healthy = {service:true,internet:true,peer:true}
    db.observe({...healthy,service:false},now-2)
    db.observe(healthy,now-1)
    const recovering = db.observe(healthy,now)
    assert.equal(recovering.healthyChecks,2)
    assert.equal(check(0,'--machine','Atlas-7','--state',dir).incidentState,'RECOVERING')
    assert.deepEqual(db.current(),recovering)
  } finally { db.close() }
})
