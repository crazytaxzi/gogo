import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { createApp } from '../src/app.mjs'

const machine='Atlas-7'

function repository(path,format='sha1') {
  const metadata=join(path,'.git'), objects=join(metadata,'objects'), branches=join(metadata,'refs','heads')
  mkdirSync(objects,{recursive:true})
  mkdirSync(branches,{recursive:true})
  writeFileSync(join(metadata,'config'),format==='sha256'
    ?'[core]\nrepositoryformatversion=1\nbare=false\n[extensions]\nobjectFormat=sha256\n'
    :'[core]\nrepositoryformatversion=0\nbare=false\n')
  const writeObject=(kind,text)=>{
    const body=Buffer.from(kind+' '+Buffer.byteLength(text)+'\0'+text)
    const id=createHash(format).update(body).digest('hex')
    const folder=join(objects,id.slice(0,2))
    mkdirSync(folder,{recursive:true})
    writeFileSync(join(folder,id.slice(2)),deflateSync(body))
    return id
  }
  const tree=writeObject('tree','')
  const commit=writeObject('commit','tree '+tree+'\n'+
    'author Fixture Reader <fixture@example.invalid> 1730000000 +0000\n'+
    'committer Fixture Reader <fixture@example.invalid> 1730000000 +0000\n\nFixture commit\n')
  const head=join(metadata,'HEAD'), packed=join(metadata,'packed-refs')
  writeFileSync(head,'ref: refs/heads/topic/work\n')
  mkdirSync(join(branches,'topic'))
  return {path,metadata,head,packed,commit,ref:join(branches,'topic','work')}
}

function fixture(t,compact=false) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-git-audit-')))
  const stateDir=join(root,'state')
  const app=createApp({machine,stateDir,compact,startJobs:false})
  t.after(async()=>{
    await app.close()
    rmSync(root,{force:true,recursive:true})
  })
  return {root,stateDir,app}
}

async function legacy(app,compact) {
  let id=0
  const send=async(method,params={})=>app.handle({jsonrpc:'2.0',id:++id,method,params})
  const init=await send('initialize',{protocolVersion:'2025-11-25',
    capabilities:{},clientInfo:{name:'git checkout fixture',version:'1'}})
  assert.equal(init.result.serverInfo.name,'Twin '+machine)
  await app.handle({jsonrpc:'2.0',method:'notifications/initialized'})
  assert.equal((await send('tools/list')).result.tools.length,compact?2:4)
  async function call(mode,args,maxResponseBytes) {
    const fields={ref:'host.git.head',...(args && {args}),...(maxResponseBytes && {maxResponseBytes})}
    return send('tools/call',{name:compact?'capabilities.define':'capabilities.'+mode,
      arguments:compact?{mode,...fields}:fields})
  }
  return {call,send}
}

for (const compact of [false,true]) test('Git checkout identity reads real refs in both profiles, compact='+compact,
  async t=>{
    const {root,app}=fixture(t,compact)
    const {call,send}=await legacy(app,compact)
    const found=await send('tools/call',{name:'capabilities.search',arguments:{query:'Git checkout identity'}})
    assert.equal(found.result.structuredContent.matches[0].ref,'host.git.head')
    const describe=await call('describe')
    assert.equal(describe.result.structuredContent.readOnly,true)
    assert.deepEqual(describe.result.structuredContent.inputSchema.required,['path'])

    const repo=repository(join(root,'checkout'))
    const read=async(expected)=>{
      const response=await call('read',{path:repo.path},1024)
      assert.equal(response.error,undefined)
      assert.equal(response.result.isError,undefined)
      assert.ok(Buffer.byteLength(JSON.stringify(response)+'\n')<=1024)
      assert.deepEqual(response.result.structuredContent,expected)
    }
    const branch={state:'branch',branch:'topic/work',commit:repo.commit,objectFormat:'sha1'}
    await read({...branch,state:'unborn',commit:null,objectFormat:null})
    writeFileSync(repo.ref,repo.commit+'\n')
    await read(branch)
    writeFileSync(repo.packed,'# pack-refs with: peeled fully-peeled sorted\n'+
      '1'.repeat(40)+' refs/heads/topic/work\n')
    await read(branch)
    rmSync(repo.ref)
    await read({...branch,commit:'1'.repeat(40)})
    const config=join(repo.metadata,'config')
    const invalidConfig='[core\n[include]\npath = /unset-config-that-must-not-be-opened\n'
    writeFileSync(config,invalidConfig)
    writeFileSync(repo.head,repo.commit+'\n')
    await read({...branch,state:'detached',branch:null})
    assert.equal(readFileSync(config,'utf8'),invalidConfig)
    assert.equal(readFileSync(repo.head,'utf8'),repo.commit+'\n')
    assert.equal(existsSync(join(repo.metadata,'index')),false)
  })

test('Git checkout identity reads SHA-256 metadata and never grants write mode',async t=>{
  const {root,app}=fixture(t)
  const repo=repository(join(root,'sha256-checkout'),'sha256')
  writeFileSync(repo.ref,repo.commit+'\n')
  const args={path:repo.path}
  const read=()=>app.dispatch('capabilities.read',{ref:'host.git.head',args})
  assert.deepEqual(await read(),{state:'branch',branch:'topic/work',commit:repo.commit,objectFormat:'sha256'})
  await assert.rejects(app.dispatch('capabilities.run',{ref:'host.git.head',args,target:machine,
    operationId:'read-only-git'}),{code:'WRITE_REQUIRED'})
})

test('Git checkout identity rejects redirected, malformed and oversized metadata',async t=>{
  const {root,stateDir,app}=fixture(t)
  const repo=repository(join(root,'checkout'))
  const read=path=>app.dispatch('capabilities.read',{ref:'host.git.head',args:{path}})
  await assert.rejects(read(root),{code:'GIT_REPOSITORY_NOT_FOUND'})
  await assert.rejects(read(repo.metadata),{code:'GIT_REPOSITORY_NOT_FOUND'})
  const linked=join(root,'linked')
  mkdirSync(linked)
  writeFileSync(join(linked,'.git'),'gitdir: '+repo.metadata+'\n')
  await assert.rejects(read(linked),{code:'GIT_LAYOUT_UNSUPPORTED'})
  for (const marker of ['commondir','reftable']) {
    writeFileSync(join(repo.metadata,marker),'ignored')
    await assert.rejects(read(repo.path),{code:'GIT_LAYOUT_UNSUPPORTED'})
    rmSync(join(repo.metadata,marker))
  }
  writeFileSync(repo.head,'ref: refs/heads/../operations.sqlite\n')
  await assert.rejects(read(repo.path),{code:'GIT_METADATA_INVALID'})
  writeFileSync(repo.head,'ref: refs/heads/'+ 'a'.repeat(129)+'\n')
  await assert.rejects(read(repo.path),{code:'GIT_METADATA_INVALID'})
  writeFileSync(repo.head,'ref: refs/heads/topic/work\n')
  writeFileSync(repo.ref,'x'.repeat(1025))
  await assert.rejects(read(repo.path),{code:'GIT_METADATA_TOO_LARGE'})
  rmSync(repo.ref)
  writeFileSync(repo.packed,Buffer.alloc(1024*1024+1))
  await assert.rejects(read(repo.path),{code:'GIT_METADATA_TOO_LARGE'})
  writeFileSync(repo.packed,repo.commit+' refs/heads/topic/work\n'+repo.commit+' refs/heads/topic/work\n')
  await assert.rejects(read(repo.path),{code:'GIT_METADATA_INVALID'})
  rmSync(repo.packed)
  linkSync(join(stateDir,'operations.sqlite'),repo.ref)
  await assert.rejects(read(repo.path),{code:'PROTECTED_STATE'})
  await assert.rejects(read(join(stateDir,'operations.sqlite')),{code:'PROTECTED_STATE'})
  rmSync(repo.ref)
  if (process.platform!=='win32') {
    symlinkSync(repo.head,repo.ref)
    await assert.rejects(read(repo.path),{code:'UNSAFE_PATH'})
  }
})
