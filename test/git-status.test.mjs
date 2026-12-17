import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createApp } from '../src/app.mjs'
import { tools } from '../src/tools.mjs'

const win=process.platform==='win32'
const git=win?'C:\\Program Files\\Git\\cmd\\git.exe':'/usr/bin/git'
const realGit={skip:(win || process.platform==='linux') && fs.existsSync(git)?false:'Fixed Git executable unavailable'}
const status=tools.find(tool=>tool.id==='git.status')
const clean={clean:true,staged:0,modified:0,untracked:0,conflicted:0}
const dirty=counts=>({...clean,clean:false,...counts})
const empty=Buffer.alloc(0)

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
  const launched=t.mock.method(childProcess,'execFile',()=>{throw new Error('unexpected invocation')})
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
  assert.equal(launched.mock.callCount(),0)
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
  let fixtureResult,settings,scratchAtCallback
  const launched=t.mock.method(childProcess,'execFile',(_command,_args,{cwd,env},callback)=>{
    settings=fs.readFileSync(join(env.GIT_DIR,'config'),'utf8')
    if (fixtureResult.throw) throw fixtureResult.throw
    queueMicrotask(()=>{
      scratchAtCallback=fs.existsSync(cwd)
      callback(fixtureResult.error??null,fixtureResult.stdout??empty,fixtureResult.stderr??empty)
    })
  })
  const failure=fields=>Object.assign(new Error('private diagnostics'),fields)
  for (const [reply,code] of [
    [{error:failure({code:'ENOENT'})},'GIT_UNAVAILABLE'],
    [{error:failure({code:'ETIMEDOUT'})},'GIT_TIMEOUT'],
    [{error:failure({killed:true,signal:'SIGKILL'})},'GIT_TIMEOUT'],
    [{error:failure({code:'ENOBUFS'})},'GIT_METADATA_TOO_LARGE'],
    [{error:failure({code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',killed:true})},'GIT_METADATA_TOO_LARGE'],
    [{stdout:Buffer.alloc(512*1024+1)},'GIT_METADATA_TOO_LARGE'],
    [{error:failure({code:1})},'GIT_STATUS_FAILED'],
    [{error:failure({signal:'SIGTERM',killed:false})},'GIT_STATUS_FAILED'],
    [{stderr:Buffer.from('private diagnostics')},'GIT_STATUS_FAILED'],
    [{stdout:Buffer.from('invalid status\0')},'GIT_STATUS_FAILED'],
    [{stdout:Buffer.from('?? private name')},'GIT_STATUS_FAILED'],
    [{stdout:'private diagnostics'},'GIT_STATUS_FAILED'],
    [{throw:failure({code:'ENOENT'})},'GIT_STATUS_FAILED']
  ]) {
    fixtureResult=reply
    scratchAtCallback=undefined
    launched.mock.resetCalls()
    await assert.rejects(inspect(path),{code,message:code})
    assert.equal(launched.mock.callCount(),1)
    assert.equal(scratchAtCallback,reply.throw?undefined:true,'scratch was removed before the child callback')
    const [command,args,options]=launched.mock.calls[0].arguments
    assert.equal(command,git)
    assert.deepEqual(args,['status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--ignore-submodules=all'])
    assert.equal(options.shell,false)
    assert.equal(options.encoding,'buffer')
    assert.equal(options.killSignal,'SIGKILL')
    assert.equal(options.windowsHide,true)
    assert.equal(options.env.GIT_TERMINAL_PROMPT,'0')
    assert.equal(options.env.GIT_NO_LAZY_FETCH,'1')
    assert.equal(options.env.GIT_CONFIG_NOSYSTEM,'1')
    assert.equal(options.env.GIT_ALLOW_PROTOCOL,'')
    assert.equal(options.env.GIT_DIR,join(options.cwd,'repo'))
    assert.equal(options.env.GIT_WORK_TREE,join(options.cwd,'tree'))
    assert.equal(settings.includes('private-author'),false)
    assert.ok(Number.isInteger(options.timeout) && options.timeout>0 && options.timeout<=5000)
    assert.equal(options.maxBuffer,512*1024)
    assert.ok(options.cwd && options.cwd!==path && !fs.existsSync(options.cwd))
  }
  fixtureResult={}
  assert.deepEqual(await inspect(path),clean)
})

test('git.status holds two isolated snapshots and rejects a third before creating scratch',{...realGit,timeout:15_000},async t=>{
  const {path}=fixture(t)
  const scratch=t.mock.method(fs,'mkdtempSync')
  const held=[]
  let ready,releasing=false
  const bothReady=new Promise(resolve=>{ready=resolve})
  t.mock.method(childProcess,'execFile',(_command,_args,{cwd},callback)=>{
    let finished=false
    function finish() {
      if (finished) return
      finished=true
      callback(null,empty,empty)
    }
    held.push({cwd,finish})
    if (held.length===2) ready()
    if (releasing || held.length>2) queueMicrotask(finish)
  })
  const first=inspect(path), second=inspect(path)
  const settled=Promise.allSettled([first,second])
  const premature=Promise.race([first,second]).then(()=>false,()=>false)
  try {
    assert.equal(await Promise.race([bothReady.then(()=>true),premature]),true,
      'both queries should reach the asynchronous child callback')
    assert.equal(scratch.mock.callCount(),2)
    assert.notEqual(held[0].cwd,held[1].cwd)
    assert.ok(held.every(({cwd})=>fs.existsSync(cwd)))
    await assert.rejects(inspect(path),{code:'GIT_BUSY',message:'GIT_BUSY'})
    assert.equal(scratch.mock.callCount(),2)
    assert.ok(held.every(({cwd})=>fs.existsSync(cwd)))

    held[0].finish()
    assert.deepEqual(await Promise.race([first,second]),clean)
    assert.equal(fs.existsSync(held[0].cwd),false)
    assert.equal(fs.existsSync(held[1].cwd),true)
    assert.deepEqual(await inspect(path),clean)
    assert.equal(scratch.mock.callCount(),3)
    assert.equal(fs.existsSync(held[2].cwd),false)
    assert.equal(fs.existsSync(held[1].cwd),true)
    held[1].finish()
    assert.deepEqual(await settled,Array.from({length:2},()=>({status:'fulfilled',value:clean})))
    assert.equal(fs.existsSync(held[1].cwd),false)
  } finally {
    releasing=true
    for (const {finish} of held) finish()
    await settled
  }
})

test('git.status rejects success after its deadline at callback or cleanup and releases capacity',realGit,async t=>{
  const {path,put}=fixture(t)
  const file=put('fixture','fixture contents')
  let phase,scratchAtCallback,now=1000
  t.mock.method(performance,'now',()=>now)
  const rm=fs.promises.rm
  t.mock.method(fs.promises,'rm',async (...args)=>{
    await rm(...args)
    if (phase==='cleanup') now+=5001
  })
  const launched=t.mock.method(childProcess,'execFile',(_command,_args,{cwd},callback)=>{
    queueMicrotask(()=>{
      scratchAtCallback=fs.existsSync(cwd)
      if (phase==='callback') now+=5001
      callback(null,empty,empty)
    })
  })
  for (phase of ['callback','cleanup']) {
    scratchAtCallback=false
    const launchTime=now+117
    const protectedPath=name=>{
      if (name===file) now=launchTime
      return false
    }
    await assert.rejects(inspect(path,{protectedPath}),{code:'GIT_TIMEOUT',message:'GIT_TIMEOUT'})
    assert.equal(scratchAtCallback,true,'scratch was removed before the child callback')
    const {cwd,timeout}=launched.mock.calls.at(-1).arguments[2]
    assert.equal(timeout,4883)
    assert.equal(fs.existsSync(cwd),false)
  }
  phase=undefined
  assert.deepEqual(await inspect(path),clean)
})

test('git.status yields during both traversal and object expansion before starting real Git',realGit,async t=>{
  const {path,put,commit}=fixture(t)
  const files=new Set(Array.from({length:96},(_,index)=>put(`files/fixture-${index}`,`fixture ${index}\n`)))
  commit()
  const visited=new Set()
  let workYield, objectYield, copies=0, scratch
  const protectedPath=name=>{
    if (files.has(name) && !visited.has(name)) {
      visited.add(name)
      if (visited.size===1) setImmediate(()=>{workYield=visited.size})
    }
    return false
  }
  const write=fs.writeFileSync
  t.mock.method(fs,'writeFileSync',(name,...args)=>{
    if (typeof name==='string' && /^[a-f0-9]{38}$/.test(basename(name)) &&
        /^[a-f0-9]{2}$/.test(basename(dirname(name))) && basename(dirname(dirname(name)))==='objects') {
      copies++
      if (copies===1) setImmediate(()=>{objectYield=copies})
    }
    return write(name,...args)
  })
  const execFile=childProcess.execFile
  const child=t.mock.method(childProcess,'execFile',(command,args,options,callback)=>{
    scratch=options.cwd
    assert.equal(visited.size,files.size)
    assert.ok(workYield>=1 && workYield<=32 && workYield<visited.size,'worktree traversal did not yield within its slice')
    assert.ok(objectYield>=1 && objectYield<=32 && objectYield<copies,'object expansion did not yield within its slice')
    return execFile(command,args,options,callback)
  })
  assert.deepEqual(await inspect(path,{protectedPath}),clean)
  assert.equal(child.mock.callCount(),1)
  assert.equal(fs.existsSync(scratch),false)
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

test('git.status accepts CRLF tracking config without passing it to Git',realGit,async t=>{
  const {path,run,put,commit}=fixture(t)
  for (const name of ['both','modified','deleted']) put(name,'base\n')
  commit()
  const remote='FixtureTrackingOrigin', branch='feature/FixtureTrackingTopic'
  const url='https://example.invalid/fixture-private-route.git'
  const fetch='+refs/heads/*:refs/remotes/'+remote+'/*', merge='refs/heads/'+branch
  run(['checkout','--quiet','-b',branch])
  const config=join(path,'.git','config'), original=fs.readFileSync(config,'utf8')
  const tracking=[`[Remote "${remote}"]`,`\tURL = ${url}`,`\tFetch = ${fetch}`,
    `[Branch "${branch}"]`,`\tRemote = ${remote}`,`\tMerge = ${merge}`]
  const bytes=Buffer.from([...original.trimEnd().split(/\r?\n/),'',...tracking,''].join('\r\n'))
  const privateValues=[remote,branch,url,fetch,merge].flatMap(value=>[value,value.toLowerCase()])
  const sanitized=config=>assert.ok(!privateValues.some(value=>config.includes(value)),
    'tracking config reached the Git subprocess or its snapshot')
  const realExec=childProcess.execFile
  const invocations=[]
  const spawned=t.mock.method(childProcess,'execFile',(command,args,options,callback)=>{
    const {cwd,env}=options
    assert.equal(command,git)
    assert.deepEqual(args,['status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--ignore-submodules=all'])
    assert.ok(cwd && cwd!==path && env.GIT_DIR===join(cwd,'repo') && env.GIT_WORK_TREE===join(cwd,'tree'))
    assert.ok(options.shell===false && options.input===undefined && env.GIT_ALLOW_PROTOCOL==='' && env.GIT_NO_LAZY_FETCH==='1')
    sanitized(JSON.stringify([command,args,options]))
    const settings=fs.readFileSync(join(env.GIT_DIR,'config'),'utf8').trimEnd().split('\n')
    assert.equal(settings.shift(),'[core]')
    assert.deepEqual(settings.map(line=>line.split('=')[0]).sort(),['autocrlf','filemode','ignorecase'])
    assert.ok(settings.every(line=>/^(?:autocrlf|filemode|ignorecase)=(?:true|false|input)$/.test(line)))
    for (const entry of fs.readdirSync(cwd,{recursive:true,withFileTypes:true})) {
      const name=join(entry.parentPath,entry.name)
      sanitized(name)
      if (entry.isFile()) sanitized(fs.readFileSync(name))
    }
    invocations.push(cwd)
    const child=realExec(command,args,options,callback)
    const end=child.stdin.end.bind(child.stdin)
    child.stdin.write=()=>assert.fail('Git status attempted to forward data on stdin')
    child.stdin.end=(data,...rest)=>{
      assert.ok(data==null || typeof data==='function','Git status attempted to forward data on stdin')
      return end(data,...rest)
    }
    child.stdin.end()
    return child
  })

  fs.writeFileSync(config,bytes)
  assert.deepEqual(await inspect(path),clean)
  fs.writeFileSync(config,original)
  put('both','staged\n')
  run(['add','both'])
  put('both','working copy\n')
  put('modified','changed\n')
  fs.unlinkSync(join(path,'deleted'))
  put('untracked','fixture\n')
  fs.writeFileSync(config,bytes)
  assert.deepEqual(await inspect(path),dirty({staged:1,modified:3,untracked:1}))
  assert.equal(spawned.mock.callCount(),2)
  assert.ok(invocations.every(cwd=>!fs.existsSync(cwd)),'Git snapshot was left behind')
  assert.ok(fs.readFileSync(config).equals(bytes),'checkout tracking config was changed')
})

test('git.status rejects unsafe tracking config before any Git subprocess',realGit,async t=>{
  const {path}=fixture(t)
  const config=join(path,'.git','config'), normal=fs.readFileSync(config,'utf8')
  const spawned=t.mock.method(childProcess,'execFile',()=>assert.fail('unsafe tracking config reached Git'))
  const remote='FixtureTrackingOrigin', url='https://example.invalid/fixture-private-route.git'
  const fetch='+refs/heads/*:refs/remotes/'+remote+'/*'
  const section=`[remote "${remote}"]\n`
  const valid=section+` url = ${url}\n fetch = ${fetch}`
  const branch='[branch "feature/FixtureTrackingTopic"]\n'
  const cases=[
    ['push URL',valid+`\n pushurl = ${url}`],['proxy',valid+`\n proxy = ${url}`],
    ['remote helper',valid+'\n uploadpack = private-helper'],['promisor',valid+'\n promisor = true'],
    ['partial clone',valid+'\n partialclonefilter = blob:none'],
    ['partial clone extension',valid+`\n[extensions]\n partialClone = ${remote}`],
    ['URL rewrite',valid+`\n[url "${url}"]\n insteadOf = https://example.invalid/other`],
    ['credential helper',valid+'\n[credential]\n helper = private-helper'],
    ['include',valid+'\n[include]\n path = private-config'],['hook',valid+'\n[core]\n hooksPath = private-hooks'],
    ['filter',valid+'\n[filter "fixture"]\n clean = private-filter'],
    ['wrong fetch target',section+` fetch = +refs/heads/*:refs/remotes/Other/*`],
    ['incorrect fetch casing',section+` fetch = +refs/heads/*:refs/remotes/${remote.toLowerCase()}/*`],
    ['nonstandard fetch source',section+` fetch = +refs/tags/*:refs/remotes/${remote}/*`],
    ['without fetch force marker',section+' fetch = '+fetch.slice(1)],
    ['empty URL',section+' url = '],['quoted URL',section+` url = "${url}"`],
    ['URL comment delimiter',section+` url = ${url}#fixture`],['URL whitespace',section+` url = ${url} suffix`],
    ['continued URL',section+` url = ${url}\\\n more`],['controlled URL',section+` url = ${url}\x1fmore`],
    ['bare carriage return',section+` url = ${url}\rmore`],
    ['unquoted subsection',`[remote ${remote}]\n url = ${url}`],
    ['invalid remote name',`[remote "../${remote}"]\n url = ${url}`],
    ['invalid branch name','[branch "feature/../topic"]\n remote = '+remote],
    ['invalid tracking remote',branch+' remote = ../'+remote],
    ['non-head merge ref',branch+' merge = refs/tags/fixture'],
    ['invalid merge ref',branch+' merge = refs/heads/feature/../topic'],
    ['lock merge ref',branch+' merge = refs/heads/feature/topic.lock']
  ]
  for (const [label,block] of cases) {
    fs.writeFileSync(config,normal+'\n'+block+'\n')
    await assert.rejects(inspect(path),{code:'GIT_LAYOUT_UNSUPPORTED',message:'GIT_LAYOUT_UNSUPPORTED'},label)
  }
  assert.equal(spawned.mock.callCount(),0)
})
