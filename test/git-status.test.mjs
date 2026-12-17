import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createApp } from '../src/app.mjs'
import { tools } from '../src/tools.mjs'

const win=process.platform==='win32'
const git=win?'C:\\Program Files\\Git\\cmd\\git.exe':'/usr/bin/git'
const realGit={skip:(win || process.platform==='linux') && fs.existsSync(git)?false:'Fixed Git executable unavailable'}
const status=tools.find(tool=>tool.id==='git.status')
const clean={clean:true,staged:0,modified:0,untracked:0,conflicted:0}
const dirty=counts=>({...clean,clean:false,...counts})

function fixture(t) {
  const root=fs.mkdtempSync(join(fs.realpathSync(tmpdir()),'twin-status-'))
  let app
  t.after(async()=>{
    await app?.close()
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  })
  const path=join(root,'private checkout')
  fs.mkdirSync(path)
  const env={HOME:root,USERPROFILE:root,XDG_CONFIG_HOME:root,TMP:root,TEMP:root,TMPDIR:root,
    GIT_CONFIG_NOSYSTEM:'1',GIT_ATTR_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',
    GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',
    GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid'}
  if (win) env.SystemRoot=process.env.SystemRoot
  function run(args,input) {
    return childProcess.execFileSync(git,args,{cwd:path,env,input,encoding:'utf8',windowsHide:true,
      timeout:15000,stdio:['pipe','pipe','pipe']}).trimEnd()
  }
  run(['init','--quiet','--initial-branch=main','--object-format=sha1'])
  const put=(name,body)=>{
    const file=join(path,name)
    fs.mkdirSync(dirname(file),{recursive:true})
    fs.writeFileSync(file,body)
    return file
  }
  const commit=()=>{
    run(['add','-A'])
    run(['commit','-q','-m','private fixture'])
  }
  return {root,path,run,put,commit,open(options){app=createApp(options);return app}}
}

// Check content, file identity and directory mtimes, including .git/index and
// its parent. A lock created and removed in the owner checkout is a write too.
function fingerprint(path) {
  const rows=[]
  function visit(name) {
    const stat=fs.lstatSync(name,{bigint:true})
    rows.push([name,stat.ino,stat.mode,stat.nlink,stat.mtimeNs,
      stat.isFile()?createHash('sha256').update(fs.readFileSync(name)).digest('hex'):null])
    if (stat.isDirectory()) for (const entry of fs.readdirSync(name).sort()) visit(join(name,entry))
  }
  visit(path)
  return rows
}

async function inspect(path,context) {
  const before=fingerprint(path)
  try { return await status.invoke({path},context) }
  finally { assert.deepEqual(fingerprint(path),before) }
}

test('git.status has a read-only path-only interface',async()=>{
  assert.equal(status?.readOnly,true)
  assert.deepEqual(status.inputSchema.required,['path'])
  assert.deepEqual(Object.keys(status.inputSchema.properties),['path'])
  assert.equal(status.inputSchema.additionalProperties,false)
  for (const args of [{},{path:'relative'},{path:tmpdir(),command:'status'}])
    await assert.rejects(status.invoke(args),{code:'INVALID_INPUT'})
})

for (const compact of [false,true]) test('git.status reads a real checkout over MCP, compact='+compact,realGit,async t=>{
  const {root,path,put,commit,open}=fixture(t)
  const stateDir=join(root,'state'), machine='Atlas-7', ref='host.git.status'
  const app=open({machine,stateDir,compact,startJobs:false})
  let id=0
  const send=(method,params)=>app.handle({jsonrpc:'2.0',id:++id,method,params})
  const init=await send('initialize',{protocolVersion:'2025-11-25',capabilities:{},
    clientInfo:{name:'Git fixture',version:'1'}})
  assert.equal(init.result.serverInfo.name,'Twin '+machine)
  await app.handle({jsonrpc:'2.0',method:'notifications/initialized'})
  const found=await send('tools/call',{name:'capabilities.search',arguments:{query:'git.status'}})
  assert.ok(found.result.structuredContent.matches.some(row=>row.ref===ref && row.readOnly))
  async function call(mode,fields={}) {
    const name=compact?'capabilities.define':'capabilities.'+mode
    return send('tools/call',{name,arguments:{ref,...(compact && {mode}),...fields}})
  }
  const description=(await call('describe')).result.structuredContent
  assert.equal(description.handler,'git.status')
  assert.equal(description.readOnly,true)
  assert.deepEqual(description.inputSchema,status.inputSchema)
  async function read(expected,args={path}) {
    const response=await call('read',{args,maxResponseBytes:1024})
    assert.ok(Buffer.byteLength(JSON.stringify(response)+'\n')<=1024)
    assert.deepEqual(response.result,{structuredContent:expected,content:[{type:'text',text:JSON.stringify(response.result.structuredContent)}],
      ...(expected.code && {isError:true})})
  }
  await read(clean)
  put('private name.txt','private content')
  await read(dirty({untracked:1}))
  commit()
  const before=fingerprint(path)
  await read(clean)
  assert.deepEqual(fingerprint(path),before)
  await read({code:'INVALID_INPUT'},{path,command:'private argument'})
  const rejected=await call('run',{args:{path},target:machine,operationId:'read-only'})
  assert.deepEqual(rejected.result.structuredContent,{code:'WRITE_REQUIRED'})
  const alias=join(path,'private state')
  fs.linkSync(join(stateDir,'operations.sqlite'),alias)
  try { await read({code:'PROTECTED_STATE'}) }
  finally { fs.unlinkSync(alias) }
})

test('git.status counts staged and working paths separately and disables rename detection',realGit,async t=>{
  const {path,run,put,commit}=fixture(t)
  put('.gitignore','ignored/\n*.tmp\n')
  put('ignored/secret','ignored bytes')
  for (const name of ['both','removed','edited','old name']) put(name,name+'\n')
  run(['add','-A'])
  assert.deepEqual(await inspect(path),dirty({staged:5}))
  commit()
  run(['checkout','--quiet','--detach'])
  assert.deepEqual(await inspect(path),clean)
  put('both','index\n')
  put('added','index only\n')
  run(['add','both','added'])
  run(['mv','old name','new name'])
  put('both','working copy\n')
  put('edited','modified\n')
  fs.unlinkSync(join(path,'removed'))
  put('dir/雪 file','one')
  put('dir/second','two')
  put('dir/ignored.tmp','ignored')
  assert.deepEqual(await inspect(path),dirty({staged:4,modified:3,untracked:2}))
})

test('git.status counts an unmerged path once without staging or modification counts',realGit,async t=>{
  const {path,run,put,commit}=fixture(t)
  put('conflict','base\n')
  commit()
  const lines=['0 '+'0'.repeat(40)+'\tconflict']
  for (const [index,text] of ['base','ours','theirs'].entries()) {
    const hash=run(['hash-object','-w','--stdin'],text+'\n')
    lines.push('100644 '+hash+' '+(index+1)+'\tconflict')
  }
  run(['update-index','--index-info'],lines.join('\n')+'\n')
  assert.equal(run(['status','--porcelain=v1']),'UU conflict')
  assert.deepEqual(await inspect(path),dirty({conflicted:1}))
})

test('git.status rejects unsafe configuration and active hooks before starting Git',realGit,async t=>{
  const {path,put}=fixture(t)
  const config=join(path,'.git','config'), normal=fs.readFileSync(config,'utf8')
  const spawned=t.mock.method(childProcess,'spawnSync',()=>{throw new Error('unexpected invocation')})
  for (const block of [
    '[core]\n hooksPath = private-hooks','[core]\n fsmonitor = private-monitor',
    '[include]\n path = private-include','[includeIf "gitdir:**"]\n path = private-include',
    '[filter "secret"]\n clean = private-filter','[extensions]\n partialClone = private-remote'
  ]) {
    fs.writeFileSync(config,normal+'\n'+block+'\n')
    await assert.rejects(inspect(path),{code:'GIT_LAYOUT_UNSUPPORTED',message:'GIT_LAYOUT_UNSUPPORTED'})
  }
  fs.writeFileSync(config,normal)
  const hook=put('.git/hooks/post-index-change','#!/bin/sh\nexit 1\n')
  fs.chmodSync(hook,0o700)
  await assert.rejects(inspect(path),{code:'GIT_LAYOUT_UNSUPPORTED'})
  assert.equal(spawned.mock.callCount(),0)
})

test('git.status refuses redirected metadata, nested checkouts, links and protected files',realGit,async t=>{
  const {root,path,put}=fixture(t)
  await assert.rejects(status.invoke({path:root}),{code:'GIT_REPOSITORY_NOT_FOUND'})
  const linked=join(root,'linked')
  fs.mkdirSync(linked)
  fs.writeFileSync(join(linked,'.git'),'gitdir: '+join(path,'.git')+'\n')
  await assert.rejects(inspect(linked),{code:'GIT_LAYOUT_UNSUPPORTED'})
  for (const name of ['.git/commondir','.git/objects/info/alternates','nested/.git']) {
    const marker=put(name,'private redirect\n')
    await assert.rejects(inspect(path),{code:'GIT_LAYOUT_UNSUPPORTED'})
    fs.unlinkSync(marker)
  }
  const reserved=put('nested/.twin-private','private')
  await assert.rejects(inspect(path),{code:'UNSAFE_PATH'})
  fs.unlinkSync(reserved)
  const file=put('private.bin','private data')
  await assert.rejects(inspect(path,{protectedPath:name=>name===file}),{code:'PROTECTED_STATE'})
  fs.linkSync(file,join(root,'alias'))
  await assert.rejects(inspect(path),{code:'UNSAFE_PATH'})
  fs.unlinkSync(join(root,'alias'))
  fs.symlinkSync(linked,join(path,'redirection'),win?'junction':'dir')
  await assert.rejects(inspect(path),{code:'UNSAFE_PATH'})
})

test('git.status refuses symlinks and submodules recorded solely in the index',realGit,async t=>{
  const {path,run,put,commit}=fixture(t)
  put('file','fixture')
  commit()
  for (const [mode,object] of [['120000','HEAD:file'],['160000','HEAD']]) {
    const id=run(['rev-parse',object])
    run(['update-index','--add','--cacheinfo',mode+','+id+',entry'])
    await assert.rejects(inspect(path),{code:'GIT_LAYOUT_UNSUPPORTED'})
  }
})

test('git.status rejects oversized input and a corrupt index',realGit,async t=>{
  const {path,put}=fixture(t)
  const large=put('large.bin','')
  fs.truncateSync(large,8*1024*1024+1)
  await assert.rejects(status.invoke({path}),{code:'GIT_METADATA_TOO_LARGE'})
  fs.unlinkSync(large)
  put('.git/index','private invalid index')
  await assert.rejects(inspect(path),{code:'GIT_METADATA_INVALID'})
})

test('git.status isolates the query from ambient Git variables and tracing',realGit,async t=>{
  const {path,root,put,commit}=fixture(t)
  put('owner.txt','private contents')
  commit()
  const trace=join(root,'trace')
  const poison={GIT_DIR:join(root,'missing'),GIT_WORK_TREE:root,GIT_INDEX_FILE:join(root,'index'),
    GIT_TRACE:trace,GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'core.fsmonitor',GIT_CONFIG_VALUE_0:'private-monitor'}
  const saved=new Map(Object.keys(poison).map(name=>[name,process.env[name]]))
  try {
    Object.assign(process.env,poison)
    assert.deepEqual(await inspect(path),clean)
    assert.equal(fs.existsSync(trace),false)
  } finally {
    for (const [name,value] of saved) {
      if (value===undefined) delete process.env[name]
      else process.env[name]=value
    }
  }
})

test('git.status bounds one isolated invocation and redacts subprocess failures',realGit,async t=>{
  const {path,put,commit}=fixture(t)
  put('private name','private contents')
  commit()
  fs.appendFileSync(join(path,'.git','config'),'\n[user]\n name = private-author\n')
  let result,settings
  const spawned=t.mock.method(childProcess,'spawnSync',(_command,_args,{env})=>{
    settings=fs.readFileSync(join(env.GIT_DIR,'config'),'utf8')
    return result
  })
  const failure=code=>({error:Object.assign(new Error('private diagnostics'),{code}),status:null})
  for (const [reply,code] of [
    [failure('ENOENT'),'GIT_UNAVAILABLE'],
    [failure('ETIMEDOUT'),'GIT_TIMEOUT'],[failure('ENOBUFS'),'GIT_METADATA_TOO_LARGE'],
    [{status:1,stderr:Buffer.from('private diagnostics')},'GIT_STATUS_FAILED'],
    [{status:0,stdout:Buffer.from('invalid status\0')},'GIT_STATUS_FAILED']
  ]) {
    result=reply
    spawned.mock.resetCalls()
    await assert.rejects(inspect(path),{code,message:code})
    assert.equal(spawned.mock.callCount(),1)
    const [command,args,options]=spawned.mock.calls[0].arguments
    assert.equal(command,git)
    assert.ok(!options.shell)
    assert.equal(options.env.GIT_TERMINAL_PROMPT,'0')
    assert.equal(options.env.GIT_NO_LAZY_FETCH,'1')
    assert.equal(options.env.GIT_CONFIG_NOSYSTEM,'1')
    assert.equal(settings.includes('private-author'),false)
    assert.ok(options.timeout>0 && Number.isFinite(options.timeout))
    assert.ok(options.maxBuffer>0 && options.maxBuffer<=512*1024)
    assert.ok(options.cwd && options.cwd!==path && !fs.existsSync(options.cwd))
    assert.equal(args.some(arg=>arg.includes(path)),false)
  }
})

test('git.status rejects loose and packed replacement refs that change the apparent HEAD',realGit,async t=>{
  const {run,path,put,commit}=fixture(t)
  put('file','base\n')
  commit()
  put('file','next\n')
  commit()
  run(['replace','HEAD','HEAD~1'])
  const ref='refs/replace/'+run(['rev-parse','HEAD'])
  assert.equal(fs.existsSync(join(path,'.git',ref)),true)
  await assert.rejects(inspect(path),{code:'GIT_LAYOUT_UNSUPPORTED'})
  run(['pack-refs','--all','--prune'])
  assert.equal(fs.existsSync(join(path,'.git',ref)),false)
  assert.ok(fs.readFileSync(join(path,'.git','packed-refs'),'utf8').includes(ref))
  await assert.rejects(inspect(path),{code:'GIT_LAYOUT_UNSUPPORTED'})
})
