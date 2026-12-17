import fs from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm, mkdir, symlink, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { tools } from '../src/tools.mjs'

const call = (id,args) => tools.find(t=>t.id===id).invoke(args)
const hash = data => createHash('sha256').update(data).digest('hex')
const before = 'a🌙\nold\n'
const content = 'a🌙\nnew\n'
const expectedSha256 = hash(before)

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'twin-io-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const path = join(root,'月.txt')
  await writeFile(path,before)
  return {root,path}
}

test('tools expose closed schemas and reject malformed input',async t=>{
  const {path}=await fixture(t)
  for(const tool of tools) {
    assert.equal(tool.handler,tool.id)
    assert.equal(tool.inputSchema.additionalProperties,false)
    for(const input of [null,[],{extra:1}])
      await assert.rejects(tool.invoke(input),{code:'INVALID_INPUT'})
  }
  for(const input of [{path:'relative'},{path,offset:-1},{path,length:65537},{path,encoding:'hex'},{path,offset:1.5}])
    await assert.rejects(call('file.read',input),{code:'INVALID_INPUT'})
  assert.equal((await call('system.info',{})).platform,process.platform)
  assert.equal((await call('file.inspect',{path})).size,Buffer.byteLength(before))
  assert.equal((await call('file.hash',{path})).sha256,expectedSha256)
  assert.equal((await call('file.read',{path,offset:1,length:4})).data,'🌙')
  assert.equal((await call('file.read',{path,offset:1,length:1,encoding:'base64'})).data,'8A==')
  await assert.rejects(call('file.read',{path,offset:2}),{code:'INVALID_UTF8'})
})

test('bounded listing and recursive filename search skip symlinks',async t=>{
  const {root,path}=await fixture(t)
  await mkdir(join(root,'nested'))
  await writeFile(join(root,'nested','月2'),'')
  await symlink(root,join(root,'nested','loop'),'junction')
  const list=await call('directory.list',{path:root,limit:1})
  assert.equal(list.entries.length,1)
  assert.equal(list.truncated,true)
  const search=await call('file.search',{path:root,query:'月'})
  assert.equal(search.matches.length,2)
  assert.equal(search.truncated,false)
  await assert.rejects(call('file.hash',{path:join(root,'nested','loop')}),{code:'UNSAFE_PATH'})
  await assert.rejects(call('file.read',{path:root}),{code:'NOT_FILE'})
  await assert.rejects(call('file.hash',{path:path+'missing'}),{code:'ENOENT'})
})

test('stage verifies both hashes, applies and reverses without overwriting intervening edits',async t=>{
  const {path}=await fixture(t)
  const staged=await call('file.stage',{path,content,expectedSha256})
  assert.equal(staged.sha256,hash(content))
  assert.equal(staged.diff.firstLine,2)
  assert.equal(await readFile(path,'utf8'),before)
  const apply={path,stageId:staged.stageId,expectedSha256,sha256:staged.sha256}
  await assert.rejects(call('file.apply',{...apply,sha256:hash('wrong')}),{code:'HASH_MISMATCH'})
  await writeFile(path,'external')
  await assert.rejects(call('file.apply',apply),{code:'HASH_MISMATCH'})
  await writeFile(path,before)
  await call('file.apply',apply)
  assert.equal(await readFile(path,'utf8'),content)
  const undo={path,stageId:staged.stageId,expectedSha256:staged.sha256}
  await writeFile(path,'external')
  await assert.rejects(call('file.rollback',undo),{code:'HASH_MISMATCH'})
  assert.equal(await readFile(path,'utf8'),'external')
  await writeFile(path,content)
  await call('file.rollback',undo)
  assert.equal(await readFile(path,'utf8'),before)
})

test('tampered stage rejected before replacement',async t=>{
  const {root,path}=await fixture(t)
  const {stageId,sha256}=await call('file.stage',{path,content,expectedSha256})
  const dir=(await readdir(root)).find(name=>name.startsWith('.twin-'))
  await writeFile(join(root,dir,'candidate'),'modified')
  await assert.rejects(call('file.apply',{path,stageId,expectedSha256,sha256}),{code:'HASH_MISMATCH'})
  assert.equal(await readFile(path,'utf8'),before)
})

test('transient post-replacement verification failure restores the prior bytes',async t=>{
  const {path}=await fixture(t)
  const {stageId,sha256}=await call('file.stage',{path,content,expectedSha256})
  const link=fs.linkSync, open=fs.openSync
  let replaced=false, injected=false
  t.mock.method(fs,'linkSync',(src,dst)=>{
    link(src,dst)
    if (dst===path) replaced=true
  })
  t.mock.method(fs,'openSync',(name,...args)=>{
    if (name===path && replaced && !injected) {
      injected=true
      throw Object.assign(new Error('transient failure'),{code:'EIO'})
    }
    return open(name,...args)
  })
  await assert.rejects(call('file.apply',{path,stageId,expectedSha256,sha256}),{code:'VERIFY_FAILED_RESTORED'})
  assert.equal(injected,true)
  assert.equal(await readFile(path,'utf8'),before)
})

test('default byte boundary returns complete Unicode code points and validates truncated bytes', async t=>{
  const {path}=await fixture(t)
  const prefix='x'.repeat(8191)
  await writeFile(path,prefix+'🌙!')
  const first=await call('file.read',{path})
  assert.equal(first.data===prefix,true)
  assert.equal(first.bytes,8191)
  assert.equal(first.eof,false)
  assert.equal((await call('file.read',{path,offset:first.bytes})).data,'🌙!')
  await assert.rejects(call('file.read',{path,offset:8192}),{code:'INVALID_UTF8'})
  await assert.rejects(call('file.read',{path,offset:8191,length:2}),{code:'RANGE_TOO_SMALL'})
  for (const bad of [[97,240,160],[97,240,97,97,97],[97,255,128]]) {
    await writeFile(path,Buffer.from(bad))
    await assert.rejects(call('file.read',{path,length:2}),{code:'INVALID_UTF8'})
  }
})

test('discard verifies bound path, exact contents and ownership before removing only its stage', async t=>{
  const {path,root}=await fixture(t)
  const {stageId}=await call('file.stage',{path,content,expectedSha256})
  const other=join(root,'other')
  await writeFile(other,before)
  const folder=join(root,'.twin-'+stageId.slice(0,32))
  const discard=()=>call('file.discard',{path,stageId})
  await assert.rejects(call('file.discard',{path:other,stageId}),{code:'HASH_MISMATCH'})
  const foreign=join(folder,'foreign')
  await writeFile(foreign,'keep')
  await assert.rejects(discard(),{code:'UNSAFE_STAGE'})
  assert.equal(await readFile(foreign,'utf8'),'keep')
  await rm(foreign)
  const candidate=join(folder,'candidate')
  await writeFile(candidate,'tampered')
  await assert.rejects(discard(),{code:'HASH_MISMATCH'})
  await writeFile(candidate,content)
  fs.linkSync(candidate,join(root,'link'))
  await assert.rejects(discard(),{code:'UNSAFE_STAGE'})
  await rm(join(root,'link'))
  const second=await call('file.stage',{path,content,expectedSha256})
  assert.deepEqual(await discard(),{discarded:true})
  await assert.rejects(readdir(folder),{code:'ENOENT'})
  assert.equal(await readFile(path,'utf8'),before)
  await rm(path)
  await call('file.discard',{path,stageId:second.stageId})
  assert.deepEqual(await readdir(root),['other'])
})

test('last-moment change at rename survives apply and rollback',async t=>{
  const {root,path}=await fixture(t)
  const {stageId,sha256}=await call('file.stage',{path,content,expectedSha256})
  const apply={path,stageId,sha256,expectedSha256}
  const rename=fs.renameSync
  let race=true
  t.mock.method(fs,'renameSync',(src,dst)=>{
    if (race) fs.writeFileSync(path,'racer')
    rename(src,dst)
  })
  await assert.rejects(call('file.apply',apply),{code:'HASH_MISMATCH'})
  assert.equal(await readFile(path,'utf8'),'racer')
  race=false
  await writeFile(path,before)
  await call('file.apply',apply)
  race=true
  await assert.rejects(call('file.rollback',{path,stageId,expectedSha256:sha256}),{code:'HASH_MISMATCH'})
  assert.equal(await readFile(path,'utf8'),'racer')
  await call('file.discard',{path,stageId})
  assert.deepEqual(await readdir(root),['月.txt'])
})

test('exclusive install preserves both a newly created target and moved original',async t=>{
  const {root,path}=await fixture(t)
  const {stageId,sha256}=await call('file.stage',{path,content,expectedSha256})
  const link=fs.linkSync
  t.mock.method(fs,'linkSync',(src,dst)=>{
    if (dst===path && !fs.existsSync(path)) fs.writeFileSync(path,'new owner',{flag:'wx'})
    link(src,dst)
  })
  await assert.rejects(call('file.apply',{path,stageId,sha256,expectedSha256}),{code:'RECOVERY_REQUIRED'})
  assert.equal(await readFile(path,'utf8'),'new owner')
  const folder=join(root,'.twin-'+stageId.slice(0,32))
  assert.ok((await readdir(folder)).some(n=>n.startsWith('held-') && fs.readFileSync(join(folder,n),'utf8')===before))
  await assert.rejects(call('file.discard',{path,stageId}),{code:'UNSAFE_STAGE'})
})

test('old open descriptor edits survive installation and block disposal',async t=>{
  const {path}=await fixture(t)
  const {stageId,sha256}=await call('file.stage',{path,content,expectedSha256})
  const fd=fs.openSync(path,'r+')
  try {
    await call('file.apply',{path,stageId,sha256,expectedSha256})
    fs.writeSync(fd,'racer')
  } finally { fs.closeSync(fd) }
  await assert.rejects(call('file.discard',{path,stageId}),{code:'HASH_MISMATCH'})
  assert.equal(await readFile(path,'utf8'),content)
})

test('unsupported hardlinks fail before moving the live target',async t=>{
  const {path}=await fixture(t)
  const {stageId,sha256}=await call('file.stage',{path,content,expectedSha256})
  t.mock.method(fs,'linkSync',()=>{throw Object.assign(new Error(),{code:'ENOTSUP'})})
  await assert.rejects(call('file.apply',{path,stageId,sha256,expectedSha256}),{code:'ENOTSUP'})
  assert.equal(await readFile(path,'utf8'),before)
  await call('file.discard',{path,stageId})
})

async function interrupted(t) {
  const {spawnSync}=await import('node:child_process')
  const {root,path}=await fixture(t)
  const {stageId,sha256}=await call('file.stage',{path,content,expectedSha256})
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import fs from 'node:fs'
    import {tools} from ${JSON.stringify(new URL('../src/tools.mjs',import.meta.url).href)}
    const args=JSON.parse(process.argv[1])
    const rename=fs.renameSync
    fs.renameSync=(src,dst)=>{
      rename(src,dst)
      if(src===args.path) process.exit(83)
    }
    await tools.find(t=>t.id==='file.apply').invoke(args)
  `,JSON.stringify({path,stageId,sha256,expectedSha256})])
  assert.equal(child.status,83,child.stderr?.toString())
  await assert.rejects(readFile(path),{code:'ENOENT'})
  return {root,path,stageId,folder:join(root,'.twin-'+stageId.slice(0,32))}
}

test('explicit recovery through dispatch restores missing target and keeps interrupted stage',async t=>{
  const {path,stageId,folder}=await interrupted(t)
  const entries=await readdir(folder)
  const args={path,stageId}
  await assert.rejects(call('file.recover',{...args,path:path+'other'}),{code:'HASH_MISMATCH'})
  await assert.rejects(call('file.recover',{...args,stageId:stageId.slice(0,96)+'0'.repeat(64)}),{code:'HASH_MISMATCH'})
  const {createApp}=await import('../src/app.mjs')
  const root=await mkdtemp(join(tmpdir(),'twin-io-app-'))
  let app
  t.after(async ()=>{
    try { app?.close() } finally { await rm(root,{recursive:true,force:true}) }
  })
  app=createApp({machine:'Atlas-7',stateDir:join(root,'state')})
  const result=await app.dispatch('capabilities.run',{target:'Atlas-7',operationId:'recover-1',ref:'host.file.recover',args})
  assert.equal(result.sha256,expectedSha256)
  assert.equal(await readFile(path,'utf8'),before)
  assert.deepEqual(await readdir(folder),entries)
  await writeFile(path,'newer')
  await assert.rejects(call('file.recover',args),{code:'EEXIST'})
  assert.equal(await readFile(path,'utf8'),'newer')
})

test('recovery refuses late concurrent creator and corrupted original',async t=>{
  const {path,stageId,folder}=await interrupted(t)
  const link=fs.linkSync
  t.mock.method(fs,'linkSync',(src,dst)=>{
    if (dst===path) fs.writeFileSync(dst,'racing creator',{flag:'wx'})
    link(src,dst)
  })
  await assert.rejects(call('file.recover',{path,stageId}),{code:'EEXIST'})
  assert.equal(await readFile(path,'utf8'),'racing creator')
  await rm(path)
  await writeFile(join(folder,'original'),'corrupt')
  await assert.rejects(call('file.recover',{path,stageId}),{code:'HASH_MISMATCH'})
  assert.equal(fs.existsSync(path),false)
})

import childProcess from 'node:child_process'
import os from 'node:os'
import { pathToFileURL } from 'node:url'

const eventIds=['event.system','event.application']
const eventRow={recordId:'9223372036854775807',eventId:65535,level:null,
  timeUtc:'2024-02-29T23:59:59.999Z',provider:'Fixture'}
const inventoryIds=['drive.list','process.list','service.list',...eventIds]
const processDetail={pid:2147483647,name:'Fixture.作業',startedUtc:'2024-02-29T23:59:59.1234567Z',
  workingSetBytes:'9223372036854775807'}
const serviceDetail={name:'Fixture_Service-1.test',status:'Running',canStop:true,canPauseAndContinue:false}
const processStopped={pid:processDetail.pid,startedUtc:processDetail.startedUtc,exited:true}
const detailCases=[
  {id:'process.inspect',input:{pid:processDetail.pid},row:processDetail,notFound:'PROCESS_NOT_FOUND',
    properties:{pid:{type:'integer',minimum:1,maximum:2147483647}}},
  {id:'service.inspect',input:{name:serviceDetail.name},row:serviceDetail,notFound:'SERVICE_NOT_FOUND',
    properties:{name:{type:'string',minLength:1,maxLength:256,pattern:'^[A-Za-z0-9._-]+$'}}}
]
test('inventory has closed read schemas and validates before checking provider availability',async t=>{
  t.mock.method(os,'platform',()=> 'linux')
  for (const id of inventoryIds) {
    const entry=tools.find(tool=>tool.id===id)
    assert.equal(entry?.readOnly,true)
    assert.equal(entry.unavailable(),'WINDOWS_REQUIRED')
    assert.deepEqual(entry.inputSchema.properties,{
      offset:{type:'integer',minimum:0,maximum:1000000,default:0},
      limit:{type:'integer',minimum:1,maximum:100,default:25}
    })
    for (const bad of [{command:'x'},{path:'x'},{limit:0},{limit:101},{limit:'1'},
      {offset:-1},{offset:1000001},{offset:0.5}])
      await assert.rejects(entry.invoke(bad),{code:'INVALID_INPUT'})
    await assert.rejects(entry.invoke({offset:1000000,limit:100}),{code:'WINDOWS_REQUIRED'})
  }
})

// Test the package path checks against real disposable files. Never execute a provider.
const inventoryDependencies=['Sentionce.Service.dll','Sentionce.Service.deps.json',
  'Sentionce.Service.runtimeconfig.json','System.Diagnostics.EventLog.dll',
  'System.ServiceProcess.ServiceController.dll']
async function inventoryFixture(t) {
  const {root}=await fixture(t)
  const src=join(root,'src'), runtime=join(root,'runtime')
  const provider=join(root,'Sentionce.Service.exe'), node=join(runtime,'node.exe')
  await mkdir(src)
  await mkdir(runtime)
  await writeFile(node,'fixture')
  await writeFile(provider,'fixture')
  for (const dependency of inventoryDependencies) await writeFile(join(root,dependency),'fixture')
  const module=join(src,'tools.mjs')
  await fs.promises.copyFile(new URL('../src/tools.mjs',import.meta.url),module)
  const {tools}=await import(pathToFileURL(module))
  const get=id=>tools.find(tool=>tool.id===id)
  t.mock.method(os,'platform',()=> 'win32')
  t.mock.property(process,'execPath',node)
  const calls=[]
  const reply={body:{items:[],more:false},error:null}
  t.mock.method(childProcess,'execFile',(file,args,options,callback)=>{
    calls.push({file,args,options,callback})
    if (reply.pending) return
    const bytes=reply.bytes??Buffer.from(JSON.stringify(reply.body))
    queueMicrotask(()=>callback(reply.error,bytes,Buffer.from('private stderr')))
  })
  return {get,root,runtime,node,provider,calls,reply}
}

test('inventory rejects missing, misplaced, linked and redirected provider paths on every call',async t=>{
  const {get,root,node,runtime,provider,calls}=await inventoryFixture(t)
  const entry=get('drive.list')
  async function unavailable() {
    assert.equal(entry.unavailable(),'WINDOWS_PROVIDER_REQUIRED')
    await assert.rejects(entry.invoke({}),{code:'WINDOWS_PROVIDER_REQUIRED'})
    assert.equal(calls.length,0)
  }
  assert.equal(entry.unavailable(),undefined)
  process.execPath=join(root,'node.exe')
  await writeFile(process.execPath,'fixture')
  await unavailable()
  process.execPath=node
  await rm(provider)
  await unavailable()
  await fs.promises.link(node,provider)
  await unavailable()
  await rm(provider)
  await writeFile(provider,'fixture')
  assert.equal(entry.unavailable(),undefined)
  await fs.promises.rename(runtime,runtime+'-other')
  await symlink(runtime+'-other',runtime,'junction')
  await unavailable()
})

test('all inventory handlers require a complete nonempty package before spawning',async t=>{
  const {get,root,calls,node,provider}=await inventoryFixture(t)
  const other=join(root,'other')
  await writeFile(other,'fixture')
  for (const file of [...inventoryDependencies.map(name=>join(root,name)),node,provider,join(root,'src','tools.mjs')]) {
    const saved=await readFile(file)
    await rm(file)
    for (const id of inventoryIds) {
      assert.equal(get(id).unavailable(),'WINDOWS_PROVIDER_REQUIRED',file)
      await assert.rejects(get(id).invoke({}),{code:'WINDOWS_PROVIDER_REQUIRED'})
    }
    for (const {id,input} of detailCases) {
      const entry=get(id)
      assert.ok(entry,'missing packaged inventory detail handler '+id)
      assert.equal(entry.unavailable(),'WINDOWS_PROVIDER_REQUIRED',file)
      await assert.rejects(entry.invoke(input),{code:'WINDOWS_PROVIDER_REQUIRED'})
    }
    await writeFile(file,'')
    assert.equal(get('drive.list').unavailable(),'WINDOWS_PROVIDER_REQUIRED',file)
    await rm(file)
    await fs.promises.link(other,file)
    assert.equal(get('process.list').unavailable(),'WINDOWS_PROVIDER_REQUIRED',file)
    await rm(file)
    await writeFile(file,saved)
    assert.equal(get('service.list').unavailable(),undefined,file)
  }
  assert.equal(calls.length,0)
})

test('inventory uses only fixed package, argv and environment and validates each row type',async t=>{
  const {get,root,provider,calls,reply}=await inventoryFixture(t)
  const rows=[{root:'C:\\',type:'Fixed'},{pid:0,name:'Idle'},{name:'月',status:'StartPending'},eventRow,eventRow]
  for (const [i,id] of inventoryIds.entries()) {
    const items=[rows[i]]
    reply.body={items,more:false}
    assert.deepEqual(await get(id).invoke({}),{items,nextOffset:null})
    const {file,args,options}=calls[i]
    assert.equal(file,provider)
    assert.deepEqual(args,['--inventory',id,'0','25'])
    assert.equal(options.cwd,root)
    assert.deepEqual(options.env,{})
    assert.equal(options.shell,false)
    assert.equal(options.windowsHide,true)
    assert.equal(options.killSignal,'SIGKILL')
    assert.ok(options.timeout>0 && options.timeout<=6000)
    assert.ok(options.maxBuffer>0 && options.maxBuffer<=512*1024)
  }
})

test('inventory pages keep the largest fitting prefix and resume at the first omitted row',async t=>{
  const {get,calls,reply}=await inventoryFixture(t)
  const entry=get('process.list')
  const items=[1,2,3].map(pid=>({pid,name:'sample'}))
  reply.body={items,more:false}
  assert.deepEqual(await entry.invoke({offset:8,limit:3},{fitsResponse:p=>p.items.length<=2}),
    {items:items.slice(0,2),nextOffset:10})
  assert.deepEqual(calls[0].args,['--inventory','process.list','8','3'])
  reply.body.more=true
  assert.deepEqual(await entry.invoke({offset:8,limit:3}),{items,nextOffset:11})
  await assert.rejects(entry.invoke({},{fitsResponse:()=>false}),{code:'RESULT_TOO_LARGE'})
  reply.body={items:[],more:false}
  assert.deepEqual(await entry.invoke({}),{items:[],nextOffset:null})
  await assert.rejects(entry.invoke({},{fitsResponse:()=>false}),{code:'RESULT_TOO_LARGE'})
})

test('inventory refuses malformed UTF-8, unexpected data and unsafe row values without leaking details',async t=>{
  const {get,reply}=await inventoryFixture(t)
  const invalid={code:'INVENTORY_INVALID_RESPONSE',message:'INVENTORY_INVALID_RESPONSE'}
  const row={pid:1,name:'sample'}
  for (const body of [null,{},[],{items:[],more:true},{items:[],more:'false'},
    {items:[],more:false,private:true},{error:'ACCESS_DENIED',secret:'private'},
    {error:'private'},{items:[row,row],more:false}]) {
    reply.body=body
    await assert.rejects(get('process.list').invoke({limit:1}),invalid)
  }
  for (const [id,rows] of [
    ['drive.list',[{root:'C:\\private',type:'Fixed'},{root:'D:\\',type:'private'}]],
    ['service.list',[{name:'private',status:'bad'},{name:1,status:'Stopped'},{name:' \u0085',status:'Running'}]],
    ['process.list',[null,[],{...row,pid:-1},{...row,pid:1.2},{...row,name:'C:\\private'},
      {...row,name:''},{...row,name:'  '},{...row,name:'\ud800'},{...row,args:'private'}]]
  ]) for (const item of rows) {
    reply.body={items:[item],more:false}
    await assert.rejects(get(id).invoke({}),invalid)
  }
  for (const bytes of [Buffer.from('{private'),Buffer.from('{"items":[{"pid":0,"name":"\xff"}],"more":false}','latin1')]) {
    reply.bytes=bytes
    await assert.rejects(get('process.list').invoke({}),invalid)
  }
})

test('inventory restricts failures to stable codes and bounds concurrent children across handlers',async t=>{
  const {get,calls,reply}=await inventoryFixture(t)
  const request=id=>get(id).invoke({})
  for (const code of ['ACCESS_DENIED','INVENTORY_FAILED']) {
    reply.body={error:code}
    await assert.rejects(request('process.list'),{code,message:code})
  }
  reply.body={items:[],more:false}
  for (const [fields,code] of [[{code:'ENOENT'},'WINDOWS_PROVIDER_REQUIRED'],[{code:'EACCES'},'ACCESS_DENIED'],
    [{code:1},'INVENTORY_FAILED'],[{killed:true},'INVENTORY_TIMEOUT'],
    [{code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'},'INVENTORY_INVALID_RESPONSE']]) {
    reply.error=Object.assign(new Error('private'),fields)
    await assert.rejects(request('drive.list'),{code,message:code})
  }
  reply.pending=true
  const pending=[request('drive.list'),request('service.list')]
  const count=calls.length
  await assert.rejects(request('process.list'),{code:'INVENTORY_BUSY'})
  assert.equal(calls.length,count)
  for (const {callback} of calls.slice(-2)) callback(null,Buffer.from(JSON.stringify(reply.body)))
  await Promise.all(pending)
  reply.pending=false
  reply.error=null
  assert.deepEqual(await request('process.list'),{items:[],nextOffset:null})
})

test('event history restricts sources and preserves exact IDs across response and window boundaries',async t=>{
  const {get,calls,reply}=await inventoryFixture(t)
  const items=[eventRow,
    {...eventRow,recordId:'9223372036854775806',level:255,provider:'🌍'.repeat(128)},
    {...eventRow,recordId:'1',level:0,eventId:0,provider:'月'}]
  const first={items:items.slice(0,2),nextOffset:999}
  const size=page=>Buffer.byteLength(JSON.stringify(page))
  for (const id of eventIds) {
    const entry=get(id)
    const prior=calls.length
    for (const bad of [{log:'Security'},{query:'*'},{channel:'System'},{machine:'remote'},{message:true}])
      await assert.rejects(entry.invoke(bad),{code:'INVALID_INPUT'})
    assert.equal(calls.length,prior)
    reply.body={items,more:false}
    assert.deepEqual(await entry.invoke({offset:997,limit:3},{fitsResponse:p=>size(p)<=size(first)}),first)
    assert.deepEqual(calls.at(-1).args,['--inventory',id,'997','3'])
    assert.deepEqual(await entry.invoke({offset:997}),{items,nextOffset:null})
    await assert.rejects(entry.invoke({},{fitsResponse:()=>false}),{code:'RESULT_TOO_LARGE'})
    reply.body={items:items.slice(2),more:false}
    assert.deepEqual(await entry.invoke({offset:999}),{items:items.slice(2),nextOffset:null})
    reply.body={items:items.slice(0,2),more:true}
    assert.deepEqual(await entry.invoke({offset:997,limit:2}),first)
    reply.body={items:[],more:false}
    for (const offset of [0,1000,1000000])
      assert.deepEqual(await entry.invoke({offset}),{items:[],nextOffset:null})
  }
})

test('event history rejects private fields and malformed metadata before response sizing',async t=>{
  const {get,reply}=await inventoryFixture(t)
  const invalid={code:'INVENTORY_INVALID_RESPONSE',message:'INVENTORY_INVALID_RESPONSE'}
  const badFields={
    recordId:[0,1,null,'','0','-1','+1','01','1.0','1e3','1\n','9223372036854775808','10000000000000000000'],
    eventId:[-1,65536,0.5,null,'0'],level:[-1,256,1.5,'1',true],
    timeUtc:[0,null,'0000-01-01T00:00:00.000Z','2023-02-29T00:00:00.000Z','2024-01-01T24:00:00.000Z',
      '2024-01-01T00:00:00Z','2024-01-01T00:00:00.001+00:00','2024-01-01T00:00:00.001z','x'.repeat(24)],
    provider:[null,1,'',' \u00a0\u3000','\ufeff',' \ufeff\u3000','a\0b','a\nb','x\u007f','a\u009f','\ud800','x'+'🌍'.repeat(128)]
  }
  const row={...eventRow,recordId:'20'}
  const malformed=[null,[],{},...['message','payload','machine','sid','user','properties'].map(key=>({...row,[key]:'private'}))]
  for (const [field,values] of Object.entries(badFields)) {
    for (const value of values) malformed.push({...row,[field]:value})
    malformed.push({...row,[field]:undefined,other:'private'})
  }
  for (const id of eventIds) {
    const entry=get(id)
    for (const bad of malformed) {
      reply.body={items:[eventRow,bad],more:false}
      await assert.rejects(entry.invoke({},{fitsResponse:()=>assert.fail('unchecked row')}),invalid)
    }
    for (const code of ['ACCESS_DENIED','INVENTORY_FAILED']) {
      reply.body={error:code}
      await assert.rejects(entry.invoke({}),{code,message:code})
      reply.body={error:code,message:'private'}
      await assert.rejects(entry.invoke({}),invalid)
    }
    reply.body={items:[row],more:false,private:'message'}
    await assert.rejects(entry.invoke({}),invalid)
  }
})

test('event history refuses duplicate or ascending IDs, oversized pages and impossible continuations',async t=>{
  const {get,reply}=await inventoryFixture(t)
  const older={...eventRow,recordId:'9223372036854775806'}
  for (const id of eventIds) {
    for (const [offset,items,more,limit=25] of [
      [0,[older,eventRow],false],[0,[eventRow,eventRow],false],[0,[eventRow,older],false,1],
      [0,[],true],[999,[eventRow,older],false],[999,[eventRow],true],[1000,[older],false],
      [1000,[],true],[1000000,[older],false]
    ]) {
      reply.body={items,more}
      await assert.rejects(get(id).invoke({offset,limit}),{code:'INVENTORY_INVALID_RESPONSE'})
    }
  }
})

test('inventory detail schemas refuse invalid identifiers even without a provider',async t=>{
  let platform='linux'
  t.mock.method(os,'platform',()=>platform)
  const spawn=t.mock.method(childProcess,'execFile',()=>assert.fail('an unavailable detail handler spawned a provider'))
  const valid={
    'process.inspect':[{pid:1},{pid:2147483647}],
    'service.inspect':[{name:'a'},{name:'A'.repeat(256)},{name:'Fixture_Service-1.test'}]
  }
  const invalid={
    'process.inspect':[-1,0,2147483648,1.5,true,null,'1','01','+1','1; command'].map(pid=>({pid})),
    'service.inspect':['','A'.repeat(257),'Display Name','Service*','Service?','Service/Other','\\\\Host\\Service',
      'Service:Other','Service\n',' Service','Service\0','月'].map(name=>({name}))
  }
  for (const {id,input,properties} of detailCases) {
    platform='linux'
    const entry=tools.find(tool=>tool.id===id)
    assert.ok(entry,'missing native inventory detail handler '+id)
    assert.equal(entry.handler,id)
    assert.equal(entry.readOnly,true)
    assert.deepEqual(entry.inputSchema,{type:'object',properties,required:Object.keys(properties),additionalProperties:false})
    assert.equal(entry.unavailable(),'WINDOWS_REQUIRED')
    for (const args of [{},null,[],{...input,path:'fixture'},{...input,machine:'remote'},
      {...input,command:'fixture'},{...input,offset:0},...invalid[id]]) {
      await assert.rejects(entry.invoke(args),{code:'INVALID_INPUT',message:'INVALID_INPUT'})
    }
    for (const args of valid[id]) await assert.rejects(entry.invoke(args),{code:'WINDOWS_REQUIRED'})
    platform='win32'
    assert.equal(entry.unavailable(),'WINDOWS_PROVIDER_REQUIRED')
    await assert.rejects(entry.invoke(input),{code:'WINDOWS_PROVIDER_REQUIRED'})
  }
  assert.equal(spawn.mock.callCount(),0)
})

test('inventory detail requests use exact provider argv and return bounded point-in-time metadata',async t=>{
  const {get,root,provider,calls,reply}=await inventoryFixture(t)
  for (const {id,input,row} of detailCases) {
    const entry=get(id)
    assert.ok(entry,'missing packaged inventory detail handler '+id)
    assert.equal(entry.unavailable(),undefined)
    reply.body=row
    const fits=t.mock.fn(value=>Buffer.byteLength(JSON.stringify(value))<=1024)
    assert.deepEqual(await entry.invoke(input,{fitsResponse:fits}),row)
    assert.deepEqual(fits.mock.calls.map(({arguments:args})=>args),[[row]])
    const {file,args,options}=calls.at(-1)
    assert.equal(file,provider)
    assert.deepEqual(args,['--inventory',id,String(Object.values(input)[0])])
    assert.equal(options.cwd,root)
    assert.deepEqual(options.env,{})
    assert.equal(options.shell,false)
    assert.equal(options.windowsHide,true)
    assert.equal(options.encoding,'buffer')
    assert.equal(options.killSignal,'SIGKILL')
    assert.ok(options.timeout>0 && options.timeout<=6000)
    assert.ok(options.maxBuffer>0 && options.maxBuffer<=512*1024)
    await assert.rejects(entry.invoke(input,{fitsResponse:()=>false}),{code:'RESULT_TOO_LARGE'})
  }

  const process=get('process.inspect'), service=get('service.inspect')
  reply.body={...processDetail,pid:1,startedUtc:'0001-01-01T00:00:00.0000001Z',workingSetBytes:'0'}
  assert.deepEqual(await process.invoke({pid:1}),reply.body)
  for (const status of ['Stopped','StartPending','StopPending','Running','ContinuePending','PausePending','Paused']) {
    reply.body={...serviceDetail,status,canStop:false,canPauseAndContinue:true}
    assert.deepEqual(await service.invoke({name:serviceDetail.name}),reply.body)
  }
  const name='A'.repeat(256)
  reply.body={...serviceDetail,name}
  assert.deepEqual(await service.invoke({name}),reply.body)
  assert.deepEqual(calls.at(-1).args,['--inventory','service.inspect',name])
})

test('process stop uses exact provider identity and validates the closed write response',async t=>{
  const {get,root,provider,calls,reply}=await inventoryFixture(t)
  const entry=get('process.stop')
  assert.equal(entry?.readOnly,false)
  assert.equal(entry.unavailable(),undefined)
  assert.deepEqual(entry.inputSchema,{
    type:'object',properties:{
      pid:{type:'integer',minimum:1,maximum:2147483647},
      startedUtc:{type:'string',minLength:28,maxLength:28,
        pattern:'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{7}Z$'}
    },required:['pid','startedUtc'],additionalProperties:false
  })
  const input={pid:processDetail.pid,startedUtc:processDetail.startedUtc}
  for (const bad of [{},{pid:0,startedUtc:input.startedUtc},{pid:input.pid},
    {pid:input.pid,startedUtc:'2023-02-29T00:00:00.0000000Z'},{...input,extra:true}])
    await assert.rejects(entry.invoke(bad),{code:'INVALID_INPUT'})
  assert.equal(calls.length,0)

  reply.body=processStopped
  assert.deepEqual(await entry.invoke(input),processStopped)
  assert.deepEqual(calls.at(-1).args,['--inventory','process.stop',String(input.pid),input.startedUtc])
  assert.equal(calls.at(-1).file,provider)
  assert.equal(calls.at(-1).options.cwd,root)

  for (const body of [null,{},[],{...processStopped,pid:1},
    {...processStopped,startedUtc:'2024-02-29T23:59:59.1234568Z'},
    {...processStopped,exited:false},{...processStopped,private:'x'}]) {
    reply.body=body
    await assert.rejects(entry.invoke(input),{code:'INVENTORY_INVALID_RESPONSE'})
  }
  for (const error of ['PROCESS_NOT_FOUND','PROCESS_STALE','ACCESS_DENIED','INVENTORY_FAILED']) {
    reply.body={error}
    await assert.rejects(entry.invoke(input),{code:error,message:error})
  }
})

test('inventory detail validators fail closed on malformed or private metadata',async t=>{
  const {get,reply}=await inventoryFixture(t)
  const invalid={code:'INVENTORY_INVALID_RESPONSE',message:'INVENTORY_INVALID_RESPONSE'}
  const processFields={
    pid:[0,2147483646,'2147483647',null],
    name:[null,1,'',' \u00a0','\ufeff','\ud800','a\nx','a\u0085x','a\u007fx','x'.repeat(257),
      'C:\\fixture','x/y','x:y','x*','x?', 'x|','x<','x>','x"'],
    startedUtc:[null,0,'0000-01-01T00:00:00.0000000Z','2023-02-29T00:00:00.0000000Z',
      '2024-01-01T24:00:00.0000000Z','2024-02-29T23:59:59.123456Z',
      '2024-02-29T23:59:59.12345678Z','2024-02-29T23:59:59.1234567+00:00',
      '2024-02-29T23:59:59.1234567z'],
    workingSetBytes:[null,0,-1,'','00','01','-0','-1','+1','1e0','1.0','1\n','9223372036854775808']
  }
  const serviceFields={name:[null,1,'',serviceDetail.name.toLowerCase(),'other','Display Name','\\\\Host\\Service'],
    status:[null,4,'running','Unknown'],canStop:[null,1,'true'],canPauseAndContinue:[null,0,'false']}
  for (const [index,{id,input,row}] of detailCases.entries()) {
    const entry=get(id)
    assert.ok(entry,'missing packaged inventory detail handler '+id)
    const badFields=index===0?processFields:serviceFields
    const privateFields=index===0?['path','args','environment','owner']:['path','displayName','machine','credentials']
    const malformed=[null,{},[],{items:[row],more:false},...privateFields.map(key=>({...row,[key]:'private'}))]
    for (const [field,values] of Object.entries(badFields)) {
      for (const value of values) malformed.push({...row,[field]:value})
      malformed.push({...row,[field]:undefined,private:'not public'})
    }
    for (const body of malformed) {
      reply.body=body
      await assert.rejects(entry.invoke(input,{fitsResponse:()=>assert.fail('unchecked inventory detail')}),invalid)
    }
    const bytes=Buffer.from(JSON.stringify(row))
    bytes[bytes.indexOf('Fixture')]=0xff
    for (const malformedBytes of [Buffer.from('{private'),bytes]) {
      reply.bytes=malformedBytes
      await assert.rejects(entry.invoke(input),invalid)
    }
    reply.bytes=undefined
  }
})

test('inventory detail errors are redacted and share provider slots with list handlers',async t=>{
  const {get,calls,reply}=await inventoryFixture(t)
  const invalid={code:'INVENTORY_INVALID_RESPONSE',message:'INVENTORY_INVALID_RESPONSE'}
  for (const {id,input,notFound} of detailCases) {
    const entry=get(id)
    assert.ok(entry,'missing packaged inventory detail handler '+id)
    for (const error of [notFound,'ACCESS_DENIED','INVENTORY_FAILED']) {
      reply.body={error}
      await assert.rejects(entry.invoke(input),{code:error,message:error})
      reply.body={error,message:'private'}
      await assert.rejects(entry.invoke(input),invalid)
    }
    for (const error of ['private',detailCases.find(detail=>detail.id!==id).notFound]) {
      reply.body={error}
      await assert.rejects(entry.invoke(input),invalid)
    }
    for (const [details,code] of [[{code:'ENOENT'},'WINDOWS_PROVIDER_REQUIRED'],[{code:'EPERM'},'ACCESS_DENIED'],
      [{code:'EACCES'},'ACCESS_DENIED'],[{code:1},'INVENTORY_FAILED'],[{killed:true},'INVENTORY_TIMEOUT'],
      [{code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'},'INVENTORY_INVALID_RESPONSE']]) {
      reply.error=Object.assign(new Error('private process diagnostics'),details)
      await assert.rejects(entry.invoke(input),{code,message:code})
    }
    reply.error=null
  }

  const [processCase,serviceCase]=detailCases
  const inspectProcess=()=>get(processCase.id).invoke(processCase.input)
  const inspectService=()=>get(serviceCase.id).invoke(serviceCase.input)
  reply.pending=true
  const timedOut=assert.rejects(inspectProcess(),{code:'INVENTORY_TIMEOUT',message:'INVENTORY_TIMEOUT'})
  const listing=get('process.list').invoke({})
  const [detail,list]=calls.slice(-2), count=calls.length
  await assert.rejects(inspectService(),{code:'INVENTORY_BUSY',message:'INVENTORY_BUSY'})
  assert.equal(calls.length,count)
  detail.callback(Object.assign(new Error('private timeout'),{killed:true}))
  await timedOut
  reply.pending=false
  reply.body=serviceDetail
  assert.deepEqual(await inspectService(),serviceDetail)
  list.callback(null,Buffer.from('{"items":[],"more":false}'))
  assert.deepEqual(await listing,{items:[],nextOffset:null})
  reply.body=processDetail
  assert.deepEqual(await inspectProcess(),processDetail)
})
