import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, renameSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createApp } from '../src/app.mjs'

const machine='Atlas-7'
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'write-reconcile-'))
  const stateDir=join(root,'state'), writeWitnessPath=join(root,'independent.sqlite')
  const apps=[]
  t.after(()=>{for (const app of apps) app.close();rmSync(root,{recursive:true,force:true})})
  const options={stateDir,writeWitnessPath,machine}
  return {root,options,open(){const app=createApp(options); apps.push(app);return app}}
}
function request(ref,args,operationId) {
  return {ref:'host.'+ref,args,operationId,target:machine}
}
const run=(app,req)=>app.dispatch('capabilities.run',req)
const definition={id:'local.info',title:'Local info',description:'System information',handler:'system.info'}

// Terminate the worker after its provider commits but before either operation
// result store receives the reply. The parent process opens fresh connections.
function crashAfterProvider(options,req) {
  const url=new URL('../src/app.mjs',import.meta.url).href
  const code=`
    import fs from 'node:fs'
    import { DatabaseSync } from 'node:sqlite'
    import { createApp } from ${JSON.stringify(url)}
    const [options,req]=JSON.parse(fs.readFileSync(0,'utf8'))
    const app=createApp(options)
    const prepare=DatabaseSync.prototype.prepare
    DatabaseSync.prototype.prepare=function(sql) {
      if(sql.includes('UPDATE effects SET outcome')) process.exit(73)
      return prepare.call(this,sql)
    }
    await app.dispatch('capabilities.run',req)
  `
  const child=spawnSync(process.execPath,['--input-type=module','-e',code],
    {input:JSON.stringify([options,req]),encoding:'utf8',timeout:10000})
  assert.equal(child.status,73,'worker did not exit before sealing the provider result')
}

test('catalog provider receipt survives worker death and later independent catalog changes',async t=>{
  const {options,open}=fixture(t)
  const req=request('catalog.create',definition,'catalog')
  crashAfterProvider(options,req)
  const app=open()
  await assert.rejects(run(app,{...req,operationId:'another'}),{code:'RECONCILIATION_REQUIRED'})
  await assert.rejects(run(app,{...req,args:{...definition,title:'changed'}}),{code:'OPERATION_CONFLICT'})
  const result=await run(app,req)
  assert.equal(result.id,definition.id)
  await run(app,request('catalog.disable',{id:result.id,expectedRevision:result.revision},'disable'))
  assert.deepEqual(await run(app,req),result)
})

test('stage and apply resolve against durable filesystem evidence after separate worker exits',async t=>{
  const {root,options,open}=fixture(t)
  const path=join(root,'target.txt'), expectedSha256=createHash('sha256').update('before').digest('hex')
  writeFileSync(path,'before')
  const stage=request('file.stage',{path,content:'private-after',expectedSha256},'stage')
  crashAfterProvider(options,stage)
  const app=open(), staged=await run(app,stage)
  assert.equal(staged.previewRetained,false)
  assert.equal(readdirSync(root).filter(n=>n.startsWith('.twin-')).length,1)
  app.close()
  const apply=request('file.apply',{path,expectedSha256,stageId:staged.stageId,sha256:staged.sha256},'apply')
  crashAfterProvider(options,apply)
  assert.deepEqual(await run(open(),apply),{sha256:staged.sha256,rolledBack:false})
  assert.equal(readFileSync(path,'utf8'),'private-after')
})

test('a missing or different independent witness never admits a fresh write after restart',async t=>{
  const {root,options,open}=fixture(t)
  const app=open()
  await run(app,request('catalog.create',definition,'original'))
  app.close()
  renameSync(options.writeWitnessPath,join(root,'retained-offline.sqlite'))
  const fresh=request('catalog.create',{...definition,id:'unrelated.info'},'fresh')
  for (const path of [options.writeWitnessPath,join(root,'other.sqlite'),undefined]) {
    const reopened=createApp({...options,writeWitnessPath:path})
    try {
      await assert.rejects(run(reopened,fresh),{code:'RECONCILIATION_REQUIRED'})
      assert.throws(()=>reopened.fenceWriter(),{code:'RECONCILIATION_REQUIRED'})
    } finally {reopened.close()}
    assert.equal(existsSync(path??(options.stateDir+'.write-witness.sqlite')),false)
  }
})

test('writer takeover fences already-open handles, including attempted takeover by a stale writer',async t=>{
  const {open}=fixture(t)
  const old=open(), successor=open()
  assert.equal(successor.fenceWriter(),2)
  assert.throws(()=>old.fenceWriter(),{code:'STALE_WRITER'})
  const req=request('catalog.create',definition,'once')
  await assert.rejects(run(old,req),{code:'STALE_WRITER'})
  assert.equal((await run(successor,req)).id,definition.id)
})

test('recovery and discard preflight refusals replay after restart and allow fresh writes',async t=>{
  const {root,open}=fixture(t)
  const path=join(root,'target.txt'), expectedSha256=createHash('sha256').update('before').digest('hex')
  writeFileSync(path,'before')
  const stage=request('file.stage',{path,expectedSha256,content:'after'},'stage')
  let app=open()
  const {stageId,sha256}=await run(app,stage)
  const folder=join(root,'.twin-'+stageId.slice(0,32))
  const recover=request('file.recover',{path,stageId},'existing')
  const discard=request('file.discard',{path,stageId},'unsafe')
  const status=id=>app.dispatch('capabilities.read',{ref:'host.operation.status',args:{operationId:id}})
  await assert.rejects(run(app,recover),{code:'EEXIST'})
  assert.equal((await status('existing')).declined,'EEXIST')
  const held=join(folder,'held-'+'1'.repeat(32))
  renameSync(path,held)
  app.close()
  app=open()
  await assert.rejects(run(app,recover),{code:'EEXIST'})
  assert.equal(existsSync(path),false)
  assert.deepEqual(await run(app,{...recover,operationId:'recover'}),
    {recovered:true,sha256:expectedSha256,stageReviewRequired:true})
  await assert.rejects(run(app,discard),{code:'UNSAFE_STAGE'})
  assert.equal((await status('unsafe')).declined,'UNSAFE_STAGE')
  assert.equal(readFileSync(held,'utf8'),'before')
  // Make the original request eligible. Replaying its refusal must still do nothing.
  renameSync(held,join(root,'preserved'))
  app.close()
  app=open()
  await assert.rejects(run(app,discard),{code:'UNSAFE_STAGE'})
  await assert.rejects(run(app,{...discard,args:{path:path+'2',stageId}}),{code:'OPERATION_CONFLICT'})
  assert.equal(readFileSync(join(folder,'candidate'),'utf8'),'after')
  writeFileSync(path,'intervening')
  const apply=request('file.apply',{path,stageId,expectedSha256,sha256},'stale')
  await assert.rejects(run(app,apply),{code:'HASH_MISMATCH'})
  assert.deepEqual(await run(app,{...discard,operationId:'discard'}),{discarded:true})
  assert.equal(readFileSync(path,'utf8'),'intervening')
})

test('interrupted discard after first unlink keeps the claim unknown across restart',async t=>{
  const {root,open,options}=fixture(t)
  const path=join(root,'target.txt'), expectedSha256=createHash('sha256').update('before').digest('hex')
  writeFileSync(path,'before')
  const app=open()
  const stage=request('file.stage',{path,expectedSha256,content:'after'},'stage')
  const {stageId}=await run(app,stage)
  const folder=join(root,'.twin-'+stageId.slice(0,32))
  app.close()
  const discard=request('file.discard',{path,stageId},'partial')
  const code=`
    import fs from 'node:fs'
    import {createApp} from ${JSON.stringify(new URL('../src/app.mjs',import.meta.url).href)}
    const [options,req,candidate]=JSON.parse(process.argv[1])
    const app=createApp(options), unlink=fs.unlinkSync
    fs.unlinkSync=function(name) {
      unlink(name)
      if(name===candidate) process.exit(74)
    }
    await app.dispatch('capabilities.run',req)
  `
  const child=spawnSync(process.execPath,['--input-type=module','-e',code,
    JSON.stringify([options,discard,join(folder,'candidate')])],{encoding:'utf8',timeout:10000})
  assert.equal(child.status,74,child.stderr)
  assert.deepEqual(readdirSync(folder),['original'])
  const restarted=open()
  await assert.rejects(run(restarted,discard),{code:'OPERATION_UNKNOWN'})
  await assert.rejects(run(restarted,{...stage,operationId:'another'}),{code:'RECONCILIATION_REQUIRED'})
  assert.equal(readFileSync(path,'utf8'),'before')
})

test('EEXIST at recovery installation stays unknown and preserves the concurrent file',async t=>{
  const {root,open}=fixture(t)
  const path=join(root,'target.txt'), expectedSha256=createHash('sha256').update('before').digest('hex')
  writeFileSync(path,'before')
  const app=open()
  const stage=request('file.stage',{path,expectedSha256,content:'after'},'stage')
  const {stageId}=await run(app,stage)
  const held=join(root,'.twin-'+stageId.slice(0,32),'held-'+'1'.repeat(32))
  renameSync(path,held)
  const link=fs.linkSync
  t.mock.method(fs,'linkSync',(from,to)=>{
    if (to===path) writeFileSync(path,'new owner',{flag:'wx'})
    return link(from,to)
  })
  const recover=request('file.recover',{path,stageId},'racing')
  await assert.rejects(run(app,recover),{code:'OPERATION_UNKNOWN'})
  app.close()
  const restarted=open()
  await assert.rejects(run(restarted,recover),{code:'OPERATION_UNKNOWN'})
  await assert.rejects(run(restarted,{...stage,operationId:'another'}),{code:'RECONCILIATION_REQUIRED'})
  assert.equal(readFileSync(path,'utf8'),'new owner')
  assert.equal(readFileSync(held,'utf8'),'before')
})

for (const creator of ['competitor','provider']) test('interrupted recovery with identical bytes from '+creator,async t=>{
  const {root,options,open}=fixture(t)
  const path=join(root,'target.txt'), expectedSha256=createHash('sha256').update('before').digest('hex')
  writeFileSync(path,'before')
  const stage=request('file.stage',{path,expectedSha256,content:'after'},'stage')
  const app=open(), {stageId}=await run(app,stage)
  const folder=join(root,'.twin-'+stageId.slice(0,32))
  renameSync(path,join(folder,'held-'+'1'.repeat(32)))
  app.close()
  const recover=request('file.recover',{path,stageId},'interrupted')
  const code=`
    import fs from 'node:fs'
    import {createApp} from ${JSON.stringify(new URL('../src/app.mjs',import.meta.url).href)}
    const [options,req,creator]=JSON.parse(process.argv[1])
    const app=createApp(options), link=fs.linkSync
    fs.linkSync=function(from,to) {
      if (to!==req.args.path) return link(from,to)
      if (creator==='provider') link(from,to)
      process.exit(75)
    }
    await app.dispatch('capabilities.run',req)
  `
  const child=spawnSync(process.execPath,['--input-type=module','-e',code,
    JSON.stringify([options,recover,creator])],{encoding:'utf8',timeout:10000})
  assert.equal(child.status,75,child.stderr)
  if (creator==='competitor') writeFileSync(path,'before',{flag:'wx'})
  const identity=fs.statSync(path,{bigint:true}).ino
  const restarted=open()
  if (creator==='provider') {
    const result={recovered:true,sha256:expectedSha256,stageReviewRequired:true}
    assert.deepEqual(await run(restarted,recover),result)
    assert.deepEqual(await run(restarted,recover),result)
    assert.equal(fs.statSync(path).nlink,1)
    await run(restarted,{...stage,operationId:'another'})
  } else {
    await assert.rejects(run(restarted,recover),{code:'OPERATION_UNKNOWN'})
    await assert.rejects(run(restarted,{...stage,operationId:'another'}),{code:'RECONCILIATION_REQUIRED'})
  }
  assert.equal(fs.statSync(path,{bigint:true}).ino,identity)
  assert.equal(readFileSync(path,'utf8'),'before')
})

test('sealed recovery survives death before proof cleanup and replay releases the extra link',async t=>{
  const {root,open,options}=fixture(t)
  const path=join(root,'target.txt'), expectedSha256=createHash('sha256').update('before').digest('hex')
  writeFileSync(path,'before')
  const app=open(), stage=request('file.stage',{path,content:'after',expectedSha256},'stage')
  const {stageId}=await run(app,stage), folder=join(root,'.twin-'+stageId.slice(0,32))
  renameSync(path,join(folder,'held-'+'1'.repeat(32)))
  app.close()
  const recover=request('file.recover',{path,stageId},'sealing')
  const code=`
    import fs from 'node:fs'
    import {basename} from 'node:path'
    import {createApp} from ${JSON.stringify(new URL('../src/app.mjs',import.meta.url).href)}
    const [options,req]=JSON.parse(process.argv[1])
    const app=createApp(options), unlink=fs.unlinkSync
    fs.unlinkSync=name=>{
      if (basename(name).startsWith('recovery-')) process.exit(76)
      return unlink(name)
    }
    await app.dispatch('capabilities.run',req)
  `
  const child=spawnSync(process.execPath,['--input-type=module','-e',code,JSON.stringify([options,recover])],
    {encoding:'utf8',timeout:10000})
  assert.equal(child.status,76,child.stderr)
  assert.equal(fs.statSync(path).nlink,2)
  const restarted=open()
  assert.deepEqual(await run(restarted,recover),{recovered:true,sha256:expectedSha256,stageReviewRequired:true})
  assert.equal(fs.statSync(path).nlink,1)
  assert.equal(readFileSync(path,'utf8'),'before')
})

const binaryDigest=value=>createHash('sha256').update(value).digest('hex')
const binaryOriginal=Buffer.concat([Buffer.from('original-private-bytes'),Buffer.from([0,255])])
const binaryCandidate=Buffer.concat([Buffer.from([255,0,128]),Buffer.from('transfer-private-bytes')])
const stageFolders=root=>readdirSync(root).filter(name=>name.startsWith('.twin-'))

function binaryFixture(t) {
  const f=fixture(t)
  const path=join(f.root,'target.bin')
  writeFileSync(path,binaryOriginal)
  const req=request('file.stage_binary',{path,contentBase64:binaryCandidate.toString('base64'),
    expectedSha256:binaryDigest(binaryOriginal),sha256:binaryDigest(binaryCandidate)},'binary')
  const status=app=>app.dispatch('capabilities.read',{ref:'host.operation.status',args:{operationId:req.operationId}})
  return {...f,path,req,status}
}

function binaryEvidence(path) {
  const {dev,ino,nlink,mtimeNs}=fs.lstatSync(path,{bigint:true})
  return {dev,ino,nlink,mtimeNs,digest:binaryDigest(readFileSync(path))}
}

// Inspect the actual stores, including uncheckpointed SQLite pages after exit.
// The two private files in the stage and the destination are outside the stores.
function checkBinaryPrivacy({stateDir,writeWitnessPath}) {
  const files=readdirSync(stateDir,{recursive:true}).map(name=>join(stateDir,name))
  for (const suffix of ['','-wal','-shm','-journal'])
    if (existsSync(writeWitnessPath+suffix)) files.push(writeWitnessPath+suffix)
  for (const path of files) {
    if (!fs.lstatSync(path).isFile()) continue
    const data=readFileSync(path)
    for (const text of ['original-private-bytes','transfer-private-bytes',binaryCandidate.toString('base64')])
      assert.equal(data.includes(text),false,'plaintext transfer data in a state file')
  }
}

test('binary stage recovers the exact reserved result after worker death without repeating the write',async t=>{
  const {root,options,open,path,req,status}=binaryFixture(t)
  const target=binaryEvidence(path)
  crashAfterProvider(options,req)
  checkBinaryPrivacy(options)
  const stages=stageFolders(root)
  assert.equal(stages.length,1)
  assert.match(stages[0],/^\.twin-[a-f0-9]{32}$/)
  const folder=join(root,stages[0]), nonce=stages[0].slice(6)
  const {expectedSha256,sha256}=req.args
  const stageId=nonce+expectedSha256+binaryDigest(JSON.stringify([path,expectedSha256,sha256,nonce]))
  const expected={stageId,expectedSha256,sha256,bytes:binaryCandidate.length}
  const evidence=()=>readdirSync(folder).sort().map(name=>[name,binaryEvidence(join(folder,name))])
  const before=evidence()
  assert.deepEqual(before.map(([name,file])=>[name,file.digest]),[['candidate',sha256],['original',expectedSha256]])
  assert.deepEqual(binaryEvidence(path),target)

  const app=open()
  assert.equal((await status(app)).state,'UNKNOWN')
  await assert.rejects(run(app,{...req,args:{...req.args,contentBase64:''}}),{code:'OPERATION_CONFLICT'})
  assert.deepEqual(await run(app,req),expected)
  assert.deepEqual(await run(app,req),expected)
  await app.close()
  const restarted=open()
  assert.deepEqual(await run(restarted,req),expected)
  const receipt=await status(restarted)
  assert.equal(receipt.state,'COMPLETED')
  assert.equal(receipt.tool,'file.stage_binary')
  assert.deepEqual(Object.keys(receipt).sort(),['completedAt','createdAt','operationId','revision','state','target','tool'])
  assert.deepEqual(stageFolders(root),stages)
  assert.deepEqual(evidence(),before)
  assert.deepEqual(binaryEvidence(path),target)
  await restarted.close()
  checkBinaryPrivacy(options)

  const {DatabaseSync}=await import('node:sqlite')
  const db=new DatabaseSync(join(options.stateDir,'operations.sqlite'),{readOnly:true})
  try {
    const row=db.prepare('SELECT result FROM operations WHERE operationId=?').get(req.operationId)
    assert.deepEqual(JSON.parse(row.result),{value:expected})
  } finally { db.close() }
})

test('binary preflight refusal remains final after the target becomes eligible',async t=>{
  const {root,options,open,path,req,status}=binaryFixture(t)
  writeFileSync(path,'different version')
  const app=open()
  await assert.rejects(run(app,req),{code:'HASH_MISMATCH'})
  assert.equal((await status(app)).declined,'HASH_MISMATCH')
  await app.close()
  writeFileSync(path,binaryOriginal)
  const target=binaryEvidence(path)
  const restarted=open()
  await assert.rejects(run(restarted,req),{code:'HASH_MISMATCH'})
  await assert.rejects(run(restarted,{...req,args:{...req.args,sha256:'0'.repeat(64)}}),{code:'OPERATION_CONFLICT'})
  assert.deepEqual(stageFolders(root),[])
  assert.equal((await run(restarted,{...req,operationId:'fresh'})).bytes,binaryCandidate.length)
  assert.equal(stageFolders(root).length,1)
  assert.deepEqual(binaryEvidence(path),target)
  await restarted.close()
  checkBinaryPrivacy(options)
})

function crashDuringBinaryStage(options,req) {
  const code=`
    import fs from 'node:fs'
    import {basename,dirname} from 'node:path'
    import {createApp} from ${JSON.stringify(new URL('../src/app.mjs',import.meta.url).href)}
    const [options,req]=JSON.parse(fs.readFileSync(0,'utf8'))
    const app=createApp(options), write=fs.writeFileSync
    fs.writeFileSync=(path,...rest)=>{
      write(path,...rest)
      if (typeof path==='string' && basename(path)==='original' &&
          basename(dirname(path)).startsWith('.twin-')) process.exit(77)
    }
    await app.dispatch('capabilities.run',req)
  `
  const child=spawnSync(process.execPath,['--input-type=module','-e',code],
    {input:JSON.stringify([options,req]),encoding:'utf8',timeout:10000})
  assert.equal(child.status,77,'worker did not exit after writing the original')
}

for (const damage of ['missing candidate','changed candidate','changed original','extra link','wrong nonce'])
  test('binary stage after worker death stays unknown with '+damage,async t=>{
    const {root,open,options,path,req,status}=binaryFixture(t)
    const target=binaryEvidence(path)
    if (damage==='missing candidate') crashDuringBinaryStage(options,req)
    else crashAfterProvider(options,req)
    const stages=stageFolders(root)
    assert.equal(stages.length,1)
    let folder=join(root,stages[0])
    const candidate=join(folder,'candidate'), original=join(folder,'original')
    if (damage==='missing candidate') assert.deepEqual(readdirSync(folder),['original'])
    if (damage==='changed candidate') writeFileSync(candidate,Buffer.alloc(binaryCandidate.length))
    if (damage==='changed original') writeFileSync(original,Buffer.alloc(binaryOriginal.length))
    if (damage==='extra link') fs.linkSync(candidate,join(root,'alias.bin'))
    if (damage==='wrong nonce') {
      const moved=folder.slice(0,-1)+(folder.endsWith('0')?'1':'0')
      renameSync(folder,moved)
      folder=moved
    }
    const evidence=()=>[stageFolders(root),readdirSync(folder).sort().map(name=>[name,binaryEvidence(join(folder,name))])]
    const damaged=evidence()
    for (let attempt=0;attempt<2;attempt++) {
      const app=open()
      await assert.rejects(run(app,req),{code:'OPERATION_UNKNOWN'})
      assert.equal((await status(app)).state,'UNKNOWN')
      await assert.rejects(run(app,{...req,operationId:'another'}),{code:'RECONCILIATION_REQUIRED'})
      assert.deepEqual(evidence(),damaged)
      assert.deepEqual(binaryEvidence(path),target)
      await app.close()
    }
    checkBinaryPrivacy(options)
  })

const partSize=1024*1024
const assemblyCandidate=Buffer.concat([Buffer.alloc(partSize,0xa5),binaryCandidate])

function createCrashFixture(t,kind) {
  const f=fixture(t)
  const candidate=kind==='assembly'?assemblyCandidate:binaryCandidate
  const path=join(f.root,'new.bin'), sha256=binaryDigest(candidate)
  const parts=[]
  if (kind==='assembly') {
    for (let offset=0;offset<candidate.length;offset+=partSize) {
      const part=join(f.root,'transfer-'+sha256+'-'+parts.length+'.part')
      writeFileSync(part,candidate.subarray(offset,offset+partSize),{flag:'wx',mode:0o600})
      parts.push(part)
    }
  }
  const req=kind==='assembly'
    ? request('file.assemble_binary',{path,size:candidate.length,sha256},'assemble')
    : request('file.create_binary',{path,contentBase64:candidate.toString('base64'),sha256},'create')
  const expected={created:true,sha256,bytes:candidate.length}
  const status=app=>app.dispatch('capabilities.read',{ref:'host.operation.status',args:{operationId:req.operationId}})
  function proof() {
    const names=stageFolders(f.root)
    assert.equal(names.length,1)
    assert.match(names[0],/^\.twin-create-[a-f0-9]{64}$/)
    return join(f.root,names[0])
  }
  return {...f,path,req,expected,status,proof,candidate,parts}
}

// Exit before the exclusive link or after the witness seals, before proof cleanup.
// Pass request data over stdin so neither binary content nor paths enter argv.
function interruptCreate({options,req},beforeLink) {
  const code=`
    import fs from 'node:fs'
    import {basename} from 'node:path'
    import {createApp} from ${JSON.stringify(new URL('../src/app.mjs',import.meta.url).href)}
    const [options,req,beforeLink]=JSON.parse(fs.readFileSync(0,'utf8'))
    const app=createApp(options), link=fs.linkSync, unlink=fs.unlinkSync
    fs.linkSync=(from,to)=>{
      if (beforeLink && to===req.args.path) process.exit(78)
      return link(from,to)
    }
    fs.unlinkSync=name=>{
      if (!beforeLink && basename(name).startsWith('.twin-create-')) process.exit(79)
      return unlink(name)
    }
    await app.dispatch('capabilities.run',req)
  `
  const child=spawnSync(process.execPath,['--input-type=module','-e',code],
    {input:JSON.stringify([options,req,beforeLink]),encoding:'utf8',timeout:10000})
  assert.equal(child.status,beforeLink?78:79,'worker did not reach the requested create boundary')
}

for (const kind of ['create','assembly']) test(
  'binary '+kind+' replays the verified link once and never recreates a deleted destination',async t=>{
  const {root,options,open,path,req,expected,status,proof,parts}=createCrashFixture(t,kind)
  crashAfterProvider(options,req)
  checkBinaryPrivacy(options)
  const linked=binaryEvidence(path)
  assert.equal(linked.digest,expected.sha256)
  assert.equal(linked.nlink,2n)
  assert.deepEqual(binaryEvidence(proof()),linked)
  // After publication, only the claim and linked file can prove the effect.
  for (const part of parts) fs.unlinkSync(part)
  let partReads=0
  if (parts.length) for (const method of ['openSync','readFileSync','lstatSync']) {
    const original=fs[method]
    t.mock.method(fs,method,(file,...args)=>{
      if (parts.includes(file)) partReads++
      return original(file,...args)
    })
  }
  const app=open()
  const pending=await status(app)
  assert.equal(pending.state,'UNKNOWN')
  assert.equal(pending.tool,req.ref.slice('host.'.length))
  await assert.rejects(run(app,{...req,args:{...req.args,path:path+'.other'}}),{code:'OPERATION_CONFLICT'})
  assert.deepEqual(binaryEvidence(proof()),linked)
  assert.deepEqual(await run(app,req),expected)
  assert.equal((await status(app)).state,'COMPLETED')
  assert.deepEqual(stageFolders(root),[])
  assert.deepEqual(binaryEvidence(path),{...linked,nlink:1n})
  assert.ok(parts.every(part=>!existsSync(part)))
  await app.close()
  writeFileSync(path,'owner edit')
  const edited=binaryEvidence(path), restarted=open()
  assert.deepEqual(await run(restarted,req),expected)
  assert.deepEqual(binaryEvidence(path),edited)
  fs.unlinkSync(path)
  assert.deepEqual(await run(restarted,req),expected)
  assert.equal(existsSync(path),false)
  assert.deepEqual(stageFolders(root),[])
  assert.equal(partReads,0,'replay consulted source parts')
  await restarted.close()
  checkBinaryPrivacy(options)
})

function substituteLinkedPair(root,path,sibling,candidate) {
  const original=binaryEvidence(path)
  // Keep the original inode allocated while another owner creates two new links.
  renameSync(path,join(root,'prior.bin'))
  renameSync(sibling,join(root,'prior.link'))
  writeFileSync(path,candidate,{flag:'wx',mode:0o600})
  fs.linkSync(path,sibling)
  const replacement=binaryEvidence(path)
  assert.notEqual(replacement.ino,original.ino)
  assert.equal(replacement.digest,original.digest)
  assert.equal(replacement.nlink,2n)
  assert.deepEqual(binaryEvidence(sibling),replacement)
}

for (const [kind,damages] of [
  ['create',['competing creator','missing proof','wrong nonce','owner edit','unrelated identical proof',
    'missing target','substituted linked pair']],
  ['assembly',['missing proof','wrong nonce','owner edit','substituted linked pair']]
]) for (const damage of damages)
  test('binary '+kind+' remains unknown after a crash with '+damage,async t=>{
    const f=createCrashFixture(t,kind)
    const {root,options,open,path,req,status,proof}=f
    if (damage==='competing creator') interruptCreate(f,true)
    else crashAfterProvider(options,req)
    const sibling=proof()
    if (damage==='competing creator') writeFileSync(path,binaryCandidate,{flag:'wx'})
    if (damage==='missing proof') fs.unlinkSync(sibling)
    if (damage==='wrong nonce') renameSync(sibling,sibling.slice(0,-1)+(sibling.endsWith('0')?'1':'0'))
    if (damage==='owner edit') writeFileSync(path,Buffer.alloc(f.candidate.length))
    if (damage==='missing target') fs.unlinkSync(path)
    if (damage==='substituted linked pair') substituteLinkedPair(root,path,sibling,f.candidate)
    if (damage==='unrelated identical proof') {
      // Both inodes have the right bytes and link count. Only their identities differ.
      renameSync(sibling,join(root,'original.link'))
      writeFileSync(sibling,binaryCandidate,{flag:'wx',mode:0o600})
      fs.linkSync(sibling,join(root,'unrelated.link'))
      assert.notEqual(binaryEvidence(path).ino,binaryEvidence(sibling).ino)
    }
    const evidence=()=>[existsSync(path)?binaryEvidence(path):null,
      stageFolders(root).sort().map(name=>[name,binaryEvidence(join(root,name))])]
    const before=evidence()
    for (let attempt=0;attempt<2;attempt++) {
      const app=open()
      await assert.rejects(run(app,req),{code:'OPERATION_UNKNOWN'})
      assert.equal((await status(app)).state,'UNKNOWN')
      await assert.rejects(run(app,{...req,operationId:'fresh'}),{code:'RECONCILIATION_REQUIRED'})
      assert.deepEqual(evidence(),before)
      await app.close()
    }
    checkBinaryPrivacy(options)
  })

for (const [kind,changes] of [
  ['create',['intact link','replaced proof','owner edit','substituted linked pair']],
  ['assembly',['intact link','substituted linked pair']]
]) for (const change of changes)
  test('binary '+kind+' after seal authenticates cleanup with '+change,async t=>{
    const f=createCrashFixture(t,kind)
    const {root,options,open,path,req,expected,status,proof}=f
    interruptCreate(f,false)
    for (const part of f.parts) fs.unlinkSync(part)
    const sibling=proof()
    assert.equal(binaryEvidence(path).nlink,2n)
    assert.deepEqual(binaryEvidence(path),binaryEvidence(sibling))
    if (change==='replaced proof') {
      fs.unlinkSync(sibling)
      writeFileSync(sibling,binaryCandidate,{flag:'wx',mode:0o600})
    }
    if (change==='owner edit') writeFileSync(path,'owner edit')
    if (change==='substituted linked pair') substituteLinkedPair(root,path,sibling,f.candidate)
    const target=binaryEvidence(path), retained=binaryEvidence(sibling)
    const app=open()
    assert.deepEqual(await run(app,req),expected)
    assert.deepEqual(await run(app,req),expected)
    assert.equal((await status(app)).state,'COMPLETED')
    if (change==='intact link') {
      assert.deepEqual(stageFolders(root),[])
      assert.deepEqual(binaryEvidence(path),{...target,nlink:1n})
    } else {
      assert.deepEqual(binaryEvidence(path),target)
      assert.deepEqual(binaryEvidence(sibling),retained)
    }
    await app.close()
    checkBinaryPrivacy(options)
  })

test('binary assembly preflight refusal survives repair and a fresh claim can publish',async t=>{
  const {root,open,path,req,parts,expected,status}=createCrashFixture(t,'assembly')
  const last=parts.at(-1)
  writeFileSync(last,Buffer.alloc(binaryCandidate.length))
  const app=open()
  await assert.rejects(run(app,req),{code:'HASH_MISMATCH'})
  assert.equal((await status(app)).declined,'HASH_MISMATCH')
  assert.equal(existsSync(path),false)
  assert.deepEqual(stageFolders(root),[])
  await app.close()
  writeFileSync(last,binaryCandidate)
  const intact=parts.map(binaryEvidence)
  const restarted=open()
  await assert.rejects(run(restarted,req),{code:'HASH_MISMATCH'})
  assert.equal(existsSync(path),false)
  assert.deepEqual(await run(restarted,{...req,operationId:'repaired'}),expected)
  assert.equal(binaryEvidence(path).digest,expected.sha256)
  assert.deepEqual(parts.map(binaryEvidence),intact)
  assert.deepEqual(stageFolders(root),[])
})
