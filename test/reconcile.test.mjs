import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, renameSync, existsSync } from 'node:fs'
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
