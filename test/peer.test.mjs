import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createApp } from '../src/app.mjs'
import { Catalog } from '../src/catalog.mjs'

import { control, identity } from './enrollment.test.mjs'
import { securePeer } from '../src/enrollment.mjs'

const game=identity('Atlas-7'),stream=identity('Borealis_2')
function pair(t) {
  const dir = mkdtempSync(join(tmpdir(),'twin-pair-'))
  const a = createApp({machine:'Atlas-7',peerMachine:'Borealis_2',stateDir:join(dir,'game')})
  const stateDir = join(dir,'stream')
  const b = createApp({machine:'Borealis_2',peerMachine:'Atlas-7',stateDir})
  a.enroll(game.member,stream.member,null)
  b.enroll(stream.member,game.member,null)
  t.after(()=>{
    a.close()
    b.close()
    rmSync(dir,{recursive:true,force:true})
  })
  return {a,b,stateDir}
}
function connect(a,b,remote=stream) {
  const left = new PassThrough(), right = new PassThrough()
  const first = a.attachPeer({input:right,output:left,intervalMs:150,credential:control(game,remote)})
  const second = b.attachPeer({input:left,output:right,intervalMs:150,credential:control(remote,game)})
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
  const profile=a.settings.current()
  a.settings.save({revision:profile.revision,values:{...profile.values,localName:'Desk',peerName:'Studio',peerId:stream.member.machine}})
  const {first,second,left,right} = connect(a,b)
  await eventually(()=>first.status().connected && second.status().connected)
  const heart = await read(a,'remote.mcp.heart')
  assert.equal(heart.machine,'Borealis_2')
  assert.equal(heart.state,'SUSPECT')
  assert.equal(heart.incidentId,undefined)
  assert.equal((await read(b,'remote.mcp.heart')).machine,'Atlas-7')
  const info = await a.dispatch('capabilities.describe',{ref:'remote.mcp.heart'})
  assert.equal(info.target,'Borealis_2')
  assert.equal(info.ref,'remote.mcp.heart')
  assert.equal(info.readOnly,true)
  await assert.rejects(read(a,'remote.mcp.heart',{extra:'unused'}),{code:'INVALID_INPUT'})
  await assert.rejects(read(a,'remote.system.info'),{code:'PEER_CAPABILITY_UNAVAILABLE'})
  await assert.rejects(a.dispatch('capabilities.run',{ref:'remote.catalog.create',
    args:definition,target:'Borealis_2',operationId:'forbidden'}),{code:'PEER_CAPABILITY_UNAVAILABLE'})
  const row = await action(a,'Atlas-7','create',definition,'new')
  await eventually(async()=> (await list(b)).some(v=>v.revision===row.revision))
  const disabled = await action(b,'Borealis_2','disable',{id:row.id,expectedRevision:row.revision},'off')
  await eventually(async()=> (await list(a)).some(v=>v.revision===disabled.revision))
  await assert.rejects(read(a,'host.'+definition.id),{code:'TOOL_DISABLED'})
  left.end()
  right.end()
  await eventually(()=>!first.status().connected && !second.status().connected)
  await assert.rejects(read(a,'remote.mcp.heart'),{code:'PEER_UNAVAILABLE'})
  assert.equal((await read(a,'host.system.info')).machine,'Atlas-7')
  assert.equal((await read(b,'host.mcp.heart')).evidence.internet,null)
})

for (const compact of [false,true]) test('public targets follow authenticated sessions across replacement, compact='+compact,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'twin-targets-'))
  const localOptions={machine:game.member.machine,stateDir:join(dir,'local'),compact}
  const setup=createApp(localOptions)
  const profile=setup.settings.current()
  setup.settings.save({revision:profile.revision,values:{...profile.values,peerId:'WrongPeer'}})
  setup.close()
  const local=createApp(localOptions)
  const replacement=identity('Cygnus')
  const next=createApp({machine:replacement.member.machine,stateDir:join(dir,'next')})
  const peerOptions={machine:stream.member.machine,stateDir:join(dir,'prior')}
  const hinted=createApp({...peerOptions,peerMachine:'WrongHint'})
  let paired
  t.after(()=>{local.close();hinted.close();paired?.close();next.close();rmSync(dir,{recursive:true,force:true})})
  const rpc=(app,method,params={})=>app.handle({jsonrpc:'2.0',method,params,id:1})
  async function start(app) {
    await rpc(app,'initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'QA',version:'1'}})
    await app.handle({jsonrpc:'2.0',method:'notifications/initialized'})
  }
  async function targets(app,name) {
    const {result}=await rpc(app,'tools/list')
    return result.tools.find(tool=>tool.name==='capabilities.'+name).inputSchema.properties.target.enum
  }
  const write=compact?'define':'run'
  function expectPeer(id) {
    const profile=local.settings.current()
    local.settings.save({revision:profile.revision,values:{...profile.values,peerId:id}})
  }
  const attachGame=peer=>local.attachPeer({input:new PassThrough(),output:new PassThrough(),credential:control(game,peer)})
  const tryWrite=target=>rpc(local,'tools/call',{name:'capabilities.'+write,arguments:{
    ref:'remote.catalog.create',operationId:'unchanged',target,...compact && {mode:'run'}
  }})
  await start(local)
  await start(hinted)
  assert.deepEqual(await targets(local,write),[game.member.machine])
  assert.deepEqual(await targets(hinted,'run'),[stream.member.machine])
  assert.equal((await tryWrite('WrongPeer')).error.code,-32602)
  hinted.close()
  paired=createApp(peerOptions)
  local.enroll(game.member,stream.member,null)
  paired.enroll(stream.member,game.member,null)
  assert.throws(()=>attachGame(stream),{code:'PEER_MISMATCH'})
  expectPeer(stream.member.machine)
  const first=connect(local,paired)
  await eventually(()=>first.first.status().connected)
  expectPeer('EditedDuringSession')
  assert.throws(()=>attachGame(stream),{code:'PEER_MISMATCH'})
  assert.equal(first.first.status().connected,true)
  assert.deepEqual(await targets(local,write),[game.member.machine,stream.member.machine])
  assert.equal((await tryWrite(stream.member.machine)).result.structuredContent.code,'PEER_CAPABILITY_UNAVAILABLE')
  local.enroll(game.member,replacement.member,stream.pin)
  assert.deepEqual(await targets(local,write),[game.member.machine])
  assert.equal((await tryWrite(stream.member.machine)).error.code,-32602)
  next.enroll(replacement.member,game.member,null)
  assert.throws(()=>attachGame(replacement),{code:'PEER_MISMATCH'})
  expectPeer('')
  const second=connect(local,next,replacement)
  await eventually(()=>second.first.status().connected)
  assert.deepEqual(await targets(local,write),[game.member.machine,replacement.member.machine])
  assert.equal((await tryWrite(replacement.member.machine)).result.structuredContent.code,'PEER_CAPABILITY_UNAVAILABLE')
  assert.equal((await tryWrite(stream.member.machine)).error.code,-32602)
  second.first.close()
  assert.deepEqual(await targets(local,write),[game.member.machine])
})

test('malformed complete histories do not change the local catalog',async t=>{
  const {a,b,stateDir} = pair(t)
  const rows = await list(b)
  const handlers = rows.map(r=>r.id)
  const source = new Catalog(join(stateDir,'catalog.sqlite'),'Borealis_2',handlers)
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
    const db = new Catalog(':memory:','Borealis_2',handlers)
    if (attack) db.merge(original)
    db.put({...definition,inputSchema:rows.find(r=>r.id==='system.info').inputSchema})
    if (attack) attack(db)
    const snapshot = db.exportChanges()
    db.close()
    const toGame = new PassThrough(), toStream = new PassThrough()
    const link = a.attachPeer({input:toGame,output:toStream,intervalMs:150,credential:control(game,stream)})
    const header = {v:1,from:'Borealis_2',to:'Atlas-7',digest:snapshot.digest}
    let authenticated
    const enrollment={current:()=>({local:{...stream.member,pin:stream.pin},peer:{...game.member,pin:game.pin}})}
    const sender=securePeer({input:toStream,output:toGame,credential:control(stream,game),enrollment,
      begin:socket=>{authenticated=socket;return {status:()=>({}),close:()=>{}}}})
    try {
      await eventually(()=>authenticated)
      authenticated.write(JSON.stringify({...header,kind:'heart',state:'SUSPECT'})+'\n')
      await eventually(()=>link.status().connected)
      authenticated.write(JSON.stringify({...header,kind:'catalog',changes:snapshot.changes,last:true})+'\n')
      await eventually(()=>!link.status().connected)
      assert.equal(link.status().connected,false)
      assert.deepEqual(await list(a),rows)
    } finally {
      sender.close()
      link.close()
    }
  }
})

test('peer CLI exits on a malformed authenticated LINK frame while its caller keeps stdin open',async t=>{
  const {stateDir}=pair(t)
  const child=spawn(process.execPath,[fileURLToPath(new URL('../src/peer.mjs',import.meta.url)),
    '--machine',stream.member.machine,'--peer',game.member.machine,'--state',stateDir],{stdio:['pipe','pipe','pipe','pipe']})
  const stopped=once(child,'close')
  child.stdio[3].end(JSON.stringify({...control(stream,game),pfx:stream.pfx.toString('base64')}))
  const enrollment={current:()=>({local:{...game.member,pin:game.pin},peer:{...stream.member,pin:stream.pin}})}
  let sent=false
  const sender=securePeer({input:child.stdout,output:child.stdin,credential:control(game,stream),enrollment,
    begin:socket=>{
      let bytes=''
      socket.on('data',chunk=>{
        if (sent) return
        bytes+=chunk.toString()
        if (!bytes.includes('\n')) return
        const frame=JSON.parse(bytes.split('\n',1)[0])
        assert.equal(frame.kind,'heart')
        socket.write(JSON.stringify({...frame,v:2,from:game.member.machine,to:stream.member.machine})+'\n')
        sent=true
      })
      return {close:()=>{},status:()=>({})}
    }})
  try {
    await eventually(()=>sent && child.exitCode!==null)
    assert.equal((await stopped)[0],0)
  } finally {
    sender.close()
    if (child.exitCode===null) child.kill()
    await stopped
  }
})

test('peer CLI exchanges catalog updates with an explicitly bound write witness',async t=>{
  const dir = mkdtempSync(join(tmpdir(),'twin-peer-witness-'))
  const stateDir = join(dir,'stream')
  const writeWitnessPath = join(dir,'peer-history.sqlite')
  let a,b
  t.after(async()=>{
    try { await Promise.all([a?.close(),b?.close()]) }
    finally { rmSync(dir,{recursive:true,force:true}) }
  })
  const cli = fileURLToPath(new URL('../src/peer.mjs',import.meta.url))
  const args = ['--machine','Borealis_2','--peer','Atlas-7','--state',stateDir]
  const binding = ['--write-witness',writeWitnessPath]
  async function oneShot(flags, message, status) {
    const child = spawn(process.execPath,[cli,...args,...flags],{stdio:['pipe','pipe','pipe','pipe']})
    const stopped = once(child,'close')
    let stdout='', stderr=''
    child.stdout.on('data',chunk=>{ stdout+=chunk })
    child.stderr.on('data',chunk=>{ stderr+=chunk })
    try {
      child.stdio[3].end(JSON.stringify(message))
      await eventually(()=>child.exitCode!==null)
      assert.equal((await stopped)[0],status,stderr)
      return {stdout,stderr}
    } finally {
      if (child.exitCode===null) child.kill()
      await stopped
    }
  }
  const registered = await oneShot([...binding,'--enroll'],{local:stream.member},0)
  assert.deepEqual(JSON.parse(registered.stdout),{local:stream.pin})
  const originalWitness=readFileSync(writeWitnessPath)
  const enrollment={local:stream.member,peer:game.member,previous:null}
  const credential={...control(stream,game),pfx:stream.pfx.toString('base64')}
  const wrongPath=join(dir,'unbound.sqlite')
  for (const flags of [[],['--write-witness',wrongPath]]) {
    const refused=await oneShot([...flags,'--enroll'],enrollment,1)
    assert.equal(refused.stdout,'')
    assert.equal(refused.stderr.trim(),'RECONCILIATION_REQUIRED')
  }
  const savedWitness=join(dir,'retained.sqlite')
  renameSync(writeWitnessPath,savedWitness)
  const unavailable=await oneShot([...binding,'--enroll'],enrollment,1)
  assert.equal(unavailable.stderr.trim(),'RECONCILIATION_REQUIRED')
  assert.equal(existsSync(writeWitnessPath),false)
  renameSync(savedWitness,writeWitnessPath)
  const admitted=await oneShot([...binding,'--enroll'],enrollment,0)
  assert.deepEqual(JSON.parse(admitted.stdout),{local:stream.pin,peer:game.pin})
  const unattached=await oneShot(['--write-witness',wrongPath],credential,1)
  assert.equal(unattached.stdout,'')
  assert.equal(unattached.stderr.trim(),'RECONCILIATION_REQUIRED')
  assert.deepEqual(readFileSync(writeWitnessPath),originalWitness)
  assert.equal(existsSync(wrongPath),false)
  assert.equal(existsSync(stateDir+'.write-witness.sqlite'),false)
  a=createApp({machine:'Atlas-7',peerMachine:'Borealis_2',stateDir:join(dir,'game')})
  b=createApp({machine:'Borealis_2',peerMachine:'Atlas-7',stateDir,writeWitnessPath})
  a.enroll(game.member,stream.member,null)
  const saved = await action(a,'Atlas-7','create',definition,'save')
  const child = spawn(process.execPath,[cli,...args,...binding],{stdio:['pipe','pipe','pipe','pipe']})
  child.stdio[3].end(JSON.stringify(credential))
  const stopped = once(child,'close')
  let diagnostics = ''
  child.stderr.on('data',chunk=>{ diagnostics+=chunk })
  try {
    const link = a.attachPeer({input:child.stdout,output:child.stdin,credential:control(game,stream)})
    await eventually(async()=>link.status().connected && (await list(b)).some(v=>v.revision===saved.revision))
    assert.equal((await read(a,'remote.mcp.heart')).machine,'Borealis_2')
    b.fenceWriter()
    const blocked = {...definition,id:'custom.blocked'}
    await action(a,'Atlas-7','create',blocked,'after-fence')
    await eventually(()=>!link.status().connected)
    assert.equal((await list(b)).some(row=>row.id===blocked.id),false)
    assert.equal((await read(b,'host.system.info')).machine,'Borealis_2')
    link.close()
    child.stdin.end()
    await eventually(()=>child.exitCode!==null)
    assert.equal((await stopped)[0],0,diagnostics)
    assert.equal(existsSync(writeWitnessPath),true)
    assert.equal(existsSync(stateDir+'.write-witness.sqlite'),false)
  } finally {
    if (child.exitCode===null) child.kill()
    await stopped
  }
})

test('published catalog seeds and owner collisions converge with a fresh native registry',async t=>{
  const {a,b,stateDir}=pair(t)
  const previousRegistry=['system.info','file.inspect','file.read','file.hash','directory.list','file.search',
    'file.stage','file.apply','file.rollback','file.recover','file.discard']
  const inventory=['drive.list','process.list','service.list','event.system','event.application']
  const details=[['process.inspect',{pid:1},'custom.process_detail'],
    ['service.inspect',{name:'Fixture.Service'},'custom.service_detail']]
  const detailIds=details.map(([id])=>id)
  const gitAndDocker=['git.status','docker.list']
  const nativeReads=['network.list','media.jpeg','media.wav',...gitAndDocker]
  const binaryStage='file.stage_binary'
  const binaryCreate='file.create_binary'
  const binaryAssemble='file.assemble_binary'
  const webStatus='web.status'
  const laterHandlers=['git.head','log.read','drive.inspect','file.find','media.inspect',...inventory,...detailIds,...nativeReads,
    binaryStage,binaryCreate,binaryAssemble,webStatus]
  const releasedRevisions={
    'catalog.create':'fab16c063bc4c35a7ef11d4e11ac905ebfc3a204ab270832a114c9d452d57236',
    'catalog.edit':'4c64f510b1472c003cd2fcd91c0a103b76dca05f9b823b5ea1a628b77836b276'
  }
  const current=await list(a)
  await a.close()

  // Recreate the published roots in this disposable installation without replacing
  // its database file or changing its installation and enrollment identity.
  const upgradedDir=join(stateDir,'..','game')
  const ledger=join(upgradedDir,'catalog.sqlite')
  const fixture=new DatabaseSync(ledger)
  try {
    const remove=fixture.prepare('DELETE FROM changes WHERE tool=?')
    for (const id of [...Object.keys(releasedRevisions),...laterHandlers]) remove.run(id)
  } finally { fixture.close() }
  const old=new Catalog(ledger,'Atlas-7',[...new Set(current.map(row=>row.handler))])
  let preserved,deleted
  try {
    for (const [id,revision] of Object.entries(releasedRevisions)) {
      const {title,description,handler,inputSchema}=current.find(row=>row.id===id)
      const schema=structuredClone(inputSchema)
      schema.properties.handler.enum=previousRegistry
      assert.equal(old.put({id,title,description,handler,inputSchema:schema}).revision,revision)
    }
    const inputSchema=current.find(row=>row.id==='system.info').inputSchema
    preserved=old.put({...definition,id:'git.head',inputSchema})
    const log=old.put({...definition,id:'log.read',inputSchema})
    deleted=old.remove(log.id,log.revision)
  } finally { old.close() }

  const upgraded=createApp({machine:'Atlas-7',peerMachine:'Borealis_2',stateDir:upgradedDir,startJobs:false})
  try {
    // Check the upgrade itself before a fresh peer can supply missing seeds.
    const seeded=await list(upgraded)
    for (const id of [...inventory,...detailIds,...nativeReads,binaryStage,binaryCreate,binaryAssemble,webStatus]) {
      const row=seeded.find(row=>row.id===id)
      assert.equal(row?.handler,id)
      assert.equal(row.revision,current.find(row=>row.id===id).revision)
    }
    const pair=connect(upgraded,b)
    await eventually(()=>pair.first.status().synced && pair.second.status().synced)
    for (const [handler,,id] of details) {
      const alias=await action(upgraded,game.member.machine,'create',
        {id,title:'Fixture native detail',description:'Inspect a local fixture target',handler},'add-'+handler.replace('.','-'))
      await eventually(async()=> (await list(b)).some(row=>row.id===id && row.revision===alias.revision))
    }
    const webAlias=await action(upgraded,game.member.machine,'create',
      {id:'custom.web_check',title:'Saved endpoint status',description:'Check the saved endpoint',handler:webStatus},
      'add-web-alias')
    await eventually(async()=> (await list(b)).some(row=>row.revision===webAlias.revision))
    const webRefs=['host.'+webStatus,'host.'+webAlias.id]
    const detailRefs=details.flatMap(([id,,alias])=>['host.'+id,'host.'+alias])
    const reason=process.platform==='win32'?'WINDOWS_PROVIDER_REQUIRED':'WINDOWS_REQUIRED'
    for (const [app,target] of [[upgraded,game.member.machine],[b,stream.member.machine]]) {
      for (const [id,revision] of Object.entries(releasedRevisions)) {
        const tool=await app.dispatch('capabilities.describe',{ref:'host.'+id})
        const schema=tool.inputSchema.oneOf?.[0]??tool.inputSchema
        assert.equal(tool.revision,revision)
        for (const handler of laterHandlers) assert.ok(schema.properties.handler.enum.includes(handler),handler)
      }
      const creation=await app.dispatch('capabilities.describe',{ref:'host.'+binaryCreate})
      assert.equal(creation.handler,binaryCreate)
      assert.equal(creation.readOnly,false)
      const assembly=await app.dispatch('capabilities.describe',{ref:'host.'+binaryAssemble})
      assert.equal(assembly.handler,binaryAssemble)
      assert.equal(assembly.target,target)
      assert.equal(assembly.readOnly,false)
      await assert.rejects(read(app,'host.'+binaryAssemble),{code:'READ_ONLY_REQUIRED'})
      const binary=await app.dispatch('capabilities.describe',{ref:'host.'+binaryStage})
      assert.equal(binary.handler,binaryStage)
      assert.equal(binary.readOnly,false)
      for (const id of gitAndDocker) {
        const tool=await app.dispatch('capabilities.describe',{ref:'host.'+id})
        assert.equal(tool.handler,id)
        assert.equal(tool.readOnly,true)
      }
      for (const [id,input,alias] of details) {
        const native=await app.dispatch('capabilities.describe',{ref:'host.'+id})
        for (const name of [id,alias]) {
          const tool=await app.dispatch('capabilities.describe',{ref:'host.'+name})
          assert.equal(tool.handler,id)
          assert.equal(tool.target,target)
          assert.equal(tool.readOnly,true)
          assert.equal(tool.available,false)
          assert.equal(tool.reason,reason)
          assert.deepEqual(tool.inputSchema,native.inputSchema)
          await assert.rejects(read(app,'host.'+name,input),{code:reason})
          await assert.rejects(read(app,'remote.'+name,input),{code:'PEER_CAPABILITY_UNAVAILABLE'})
        }
      }
      for (const query of ['process','service','fixture native detail']) {
        const {matches}=await app.dispatch('capabilities.search',{query,limit:50})
        assert.ok(matches.every(({ref})=>!detailRefs.includes(ref)))
      }
      const {matches}=await app.dispatch('capabilities.search',{query:'web'})
      assert.ok(matches.every(({ref})=>!webRefs.includes(ref)))
      for (const ref of webRefs) {
        const tool=await app.dispatch('capabilities.describe',{ref})
        assert.equal(tool.handler,webStatus)
        assert.equal(tool.target,target)
        assert.equal(tool.readOnly,true)
        assert.equal(tool.available,false)
        assert.equal(tool.reason,'WEB_NOT_CONFIGURED')
        assert.deepEqual(tool.inputSchema,{type:'object',properties:{},required:[],additionalProperties:false})
        await assert.rejects(read(app,ref),{code:'WEB_NOT_CONFIGURED'})
      }
      const rows=await list(app)
      assert.equal(rows.find(row=>row.id==='git.head').conflict,true)
      assert.equal(rows.find(row=>row.id==='log.read').enabled,false)
      for (const entry of [preserved,deleted]) {
        const {branches}=await read(app,'host.catalog.branches',{id:entry.id})
        assert.ok(branches.some(branch=>branch.revision===entry.revision && branch.deleted===entry.deleted))
      }
    }
    const alias=await action(upgraded,'Atlas-7','create',{...definition,id:'custom.checkout',handler:'git.head'},
      'add-new-handler-alias')
    await eventually(async()=> (await list(b)).some(row=>row.revision===alias.revision))
  } finally { await upgraded.close() }
})
