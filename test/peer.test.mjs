import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createApp } from '../src/app.mjs'
import { Catalog } from '../src/catalog.mjs'

function pair(t) {
  const dir = mkdtempSync(join(tmpdir(),'twin-pair-'))
  const a = createApp({machine:'GamePC',stateDir:join(dir,'game')})
  const stateDir = join(dir,'stream')
  const b = createApp({machine:'StreamingPC',stateDir})
  t.after(()=>{
    a.close()
    b.close()
    rmSync(dir,{recursive:true,force:true})
  })
  return {a,b,stateDir}
}
function connect(a,b) {
  const left = new PassThrough(), right = new PassThrough()
  const first = a.attachPeer({input:right,output:left,intervalMs:150})
  const second = b.attachPeer({input:left,output:right,intervalMs:150})
  return {left,right,first,second}
}
async function eventually(condition) {
  const end = Date.now()+6000
  while (Date.now()<end) {
    if (await condition()) return
    await delay(30)
  }
  assert.fail('Timed out waiting for peer condition')
}
const read = (app,ref,args={})=>app.dispatch('capabilities.read',{ref,args})
const list = async app=>(await read(app,'host.catalog.list',{limit:50})).items
const action = (app,target,id,args,operationId)=>app.dispatch('capabilities.run',
  {ref:'host.catalog.'+id,target,operationId,args})
const definition = {id:'custom.peer',title:'System details',description:'Inspect system',handler:'system.info'}

test('paired catalogs converge while only fresh remote health can be read',async t=>{
  const {a,b} = pair(t)
  const {first,second,left,right} = connect(a,b)
  await eventually(()=>first.status().connected && second.status().connected)
  const heart = await read(a,'remote.mcp.heart')
  assert.equal(heart.machine,'StreamingPC')
  assert.equal(heart.state,'SUSPECT')
  assert.equal(heart.incidentId,undefined)
  assert.equal((await read(b,'remote.mcp.heart')).machine,'GamePC')
  const info = await a.dispatch('capabilities.describe',{ref:'remote.mcp.heart'})
  assert.equal(info.target,'StreamingPC')
  assert.equal(info.ref,'remote.mcp.heart')
  assert.equal(info.readOnly,true)
  await assert.rejects(read(a,'remote.mcp.heart',{extra:'unused'}),{code:'INVALID_INPUT'})
  await assert.rejects(read(a,'remote.system.info'),{code:'PEER_CAPABILITY_UNAVAILABLE'})
  await assert.rejects(a.dispatch('capabilities.run',{ref:'remote.catalog.create',
    args:definition,target:'StreamingPC',operationId:'forbidden'}),{code:'PEER_CAPABILITY_UNAVAILABLE'})
  const row = await action(a,'GamePC','create',definition,'new')
  await eventually(async()=> (await list(b)).some(v=>v.revision===row.revision))
  const disabled = await action(b,'StreamingPC','disable',{id:row.id,expectedRevision:row.revision},'off')
  await eventually(async()=> (await list(a)).some(v=>v.revision===disabled.revision))
  await assert.rejects(read(a,'host.'+definition.id),{code:'TOOL_DISABLED'})
  left.end()
  right.end()
  await eventually(()=>!first.status().connected && !second.status().connected)
  await assert.rejects(read(a,'remote.mcp.heart'),{code:'PEER_UNAVAILABLE'})
  assert.equal((await read(a,'host.system.info')).machine,'GamePC')
  assert.equal((await read(b,'host.mcp.heart')).evidence.internet,null)
})

test('malformed complete histories do not change the local catalog',async t=>{
  const {a,b,stateDir} = pair(t)
  const rows = await list(b)
  const handlers = rows.map(r=>r.id)
  const source = new Catalog(join(stateDir,'catalog.sqlite'),'StreamingPC',handlers)
  const original = source.exportChanges()
  source.close()
  const attacks = [
    db=>db.setEnabled('mcp.heart',false,db.get('mcp.heart').revision),
    db=>db.put({...definition,id:'custom.control',handler:'catalog.list',inputSchema:db.get('catalog.list').inputSchema}),
    db=>db.put({...definition,id:'custom.incorrect',inputSchema:{type:'object'}}),
    db=>db.put({...definition,id:'host.indirect',inputSchema:db.get('system.info').inputSchema}),
    null
  ]
  for (const attack of attacks) {
    const db = new Catalog(':memory:','StreamingPC',handlers)
    if (attack) db.merge(original)
    db.put({...definition,inputSchema:rows.find(r=>r.id==='system.info').inputSchema})
    if (attack) attack(db)
    const snapshot = db.exportChanges()
    db.close()
    const toGame = new PassThrough(), toStream = new PassThrough()
    const link = a.attachPeer({input:toGame,output:toStream,intervalMs:150})
    const header = {v:1,from:'StreamingPC',to:'GamePC',digest:snapshot.digest}
    try {
      toGame.write(JSON.stringify({...header,kind:'heart',state:'SUSPECT'})+'\n')
      await eventually(()=>link.status().connected)
      toGame.write(JSON.stringify({...header,kind:'catalog',changes:snapshot.changes,last:true})+'\n')
      await eventually(()=>toGame.listenerCount('data')===0)
      assert.equal(link.status().connected,false)
      assert.deepEqual(await list(a),rows)
    } finally {
      link.close()
    }
  }
})

test('peer CLI exchanges real catalog updates without starting a network listener',async t=>{
  const {a,b,stateDir} = pair(t)
  const saved = await action(a,'GamePC','create',definition,'save')
  const child = spawn(process.execPath,[fileURLToPath(new URL('../src/peer.mjs',import.meta.url)),
    '--machine','StreamingPC','--state',stateDir],{stdio:['pipe','pipe','pipe']})
  const stopped = once(child,'close')
  let diagnostics = ''
  child.stderr.on('data',chunk=>{ diagnostics+=chunk })
  try {
    const link = a.attachPeer({input:child.stdout,output:child.stdin})
    await eventually(async()=>link.status().connected && (await list(b)).some(v=>v.revision===saved.revision))
    assert.equal((await read(a,'remote.mcp.heart')).machine,'StreamingPC')
    link.close()
    child.stdin.end()
    await eventually(()=>child.exitCode!==null)
    assert.equal((await stopped)[0],0,diagnostics)
  } finally {
    if (child.exitCode===null) child.kill()
    await stopped
  }
})
