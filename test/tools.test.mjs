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
