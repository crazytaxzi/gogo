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
    import { DatabaseSync } from 'node:sqlite'
    import { createApp } from ${JSON.stringify(url)}
    const [options,req]=JSON.parse(process.argv[1])
    const app=createApp(options)
    const prepare=DatabaseSync.prototype.prepare
    DatabaseSync.prototype.prepare=function(sql) {
      if(sql.includes('UPDATE effects SET outcome')) process.exit(73)
      return prepare.call(this,sql)
    }
    await app.dispatch('capabilities.run',req)
  `
  const child=spawnSync(process.execPath,['--input-type=module','-e',code,JSON.stringify([options,req])],{encoding:'utf8',timeout:10000})
  assert.equal(child.status,73,child.stderr)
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
