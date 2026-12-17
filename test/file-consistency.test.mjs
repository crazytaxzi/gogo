import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { tools } from '../src/tools.mjs'

const original=Buffer.from('A🌙Z')
const replacement=Buffer.from('B🌕Y')
const stamp=new Date('2000-01-01T00:00:00Z')
const digest=data=>createHash('sha256').update(data).digest('hex')
const invoke=(id,args,context)=>tools.find(tool=>tool.id===id).invoke(args,context)
const checks=[
  ['file.hash',path=>({path})],
  ['file.read',path=>({path,encoding:'base64'})]
]

function fixture(t,data=original) {
  const root=fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()),'twin-file-consistency-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50}))
  const path=join(root,'target.bin')
  fs.writeFileSync(path,data,{flag:'wx'})
  fs.utimesSync(path,stamp,stamp)
  return path
}

// Hook the completed byte reads, rather than racing a filesystem operation
// against a wall clock. The original implementation reads both tools synchronously.
function interceptReads(t,path,{readLength=length=>length,afterRead=()=>{}}) {
  const readSync=fs.readSync, open=fs.promises.open
  t.mock.method(fs,'readSync',(fd,buffer,offset,length,position)=>{
    const wanted=readLength(length,position)
    const count=wanted ? readSync(fd,buffer,offset,wanted,position) : 0
    if (count) afterRead(position,count,length)
    return count
  })
  t.mock.method(fs.promises,'open',async (name,...args)=>{
    const handle=await open(name,...args)
    if (name!==path) return handle
    const read=handle.read.bind(handle)
    t.mock.method(handle,'read',async (buffer,offset,length,position)=>{
      const wanted=readLength(length,position)
      const result=wanted ? await read(buffer,offset,wanted,position) : {bytesRead:0,buffer}
      if (result.bytesRead) afterRead(position,result.bytesRead,length)
      return result
    })
    return handle
  })
}

for (const [id,args] of checks) {
  test(id+' rejects a same-size replacement during the call and can read the new snapshot',async t=>{
    const path=fixture(t), preserved=join(dirname(path),'prior.bin'), next=join(dirname(path),'next.bin')
    fs.writeFileSync(next,replacement,{flag:'wx'})
    fs.utimesSync(next,stamp,stamp)
    let changed=false
    interceptReads(t,path,{afterRead(){
      if (changed) return
      fs.renameSync(path,preserved)
      fs.renameSync(next,path)
      changed=true
    }})
    await assert.rejects(invoke(id,args(path)),{code:'FILE_CHANGED'})
    assert.equal(changed,true)
    assert.deepEqual(fs.readFileSync(preserved),original)
    const result=await invoke(id,args(path))
    if (id==='file.hash') assert.deepEqual(result,{size:replacement.length,sha256:digest(replacement)})
    else assert.equal(result.data,replacement.toString('base64'))
  })

  test(id+' distinguishes mid-call disappearance from an initially missing file',async t=>{
    const path=fixture(t)
    interceptReads(t,path,{afterRead(){ fs.renameSync(path,join(dirname(path),'retained.bin')) }})
    await assert.rejects(invoke(id,args(path)),{code:'FILE_CHANGED'})
    await assert.rejects(invoke(id,args(path)),{code:'ENOENT'})
  })

  test(id+' rejects an in-place truncate after some bytes were read',async t=>{
    const path=fixture(t)
    interceptReads(t,path,{afterRead(){ fs.truncateSync(path,2) }})
    await assert.rejects(invoke(id,args(path)),{code:'FILE_CHANGED'})
    assert.equal(fs.statSync(path).size,2)
  })

  test(id+' rejects premature EOF without a metadata change',async t=>{
    const path=fixture(t)
    interceptReads(t,path,{readLength:(length,position)=>position===0 ? Math.min(length,2) : 0})
    await assert.rejects(invoke(id,args(path)),{code:'FILE_CHANGED'})
    assert.equal(fs.statSync(path).size,original.length)
  })

  test(id+' checks ctime even when a same-size rewrite restores mtime',async t=>{
    const path=fixture(t), initial=fs.lstatSync(path,{bigint:true}), lstat=fs.lstatSync
    let changed=false
    // Fix the post-read ctime tick even on filesystems with coarse time resolution.
    t.mock.method(fs,'lstatSync',(name,options)=>{
      const stat=lstat(name,options)
      if (name===path && options?.bigint && changed) stat.ctimeNs=initial.ctimeNs+1n
      return stat
    })
    interceptReads(t,path,{afterRead(){
      if (changed) return
      fs.writeFileSync(path,replacement)
      fs.utimesSync(path,stamp,stamp)
      changed=true
    }})
    await assert.rejects(invoke(id,args(path)),{code:'FILE_CHANGED'})
    const after=lstat(path,{bigint:true})
    assert.equal(after.size,initial.size)
    assert.equal(after.mtimeNs,initial.mtimeNs)
    assert.equal(after.ino,initial.ino)
  })

  test(id+' rechecks protection before returning bytes or a digest',async t=>{
    const path=fixture(t)
    let protectedNow=false
    interceptReads(t,path,{afterRead(){ protectedNow=true }})
    const context={protectedPath:name=>name===path && protectedNow}
    await assert.rejects(invoke(id,args(path),context),{code:'PROTECTED_STATE'})
  })
}

test('file.read revalidates the named file after checking a split UTF-8 scalar',async t=>{
  const path=fixture(t), preserved=join(dirname(path),'retained.bin')
  let checkedContinuation=false
  interceptReads(t,path,{afterRead(position){
    if (position!==1) return
    checkedContinuation=true
    fs.renameSync(path,preserved)
    fs.writeFileSync(path,replacement,{flag:'wx'})
  }})
  await assert.rejects(invoke('file.read',{path,length:2}),{code:'FILE_CHANGED'})
  assert.equal(checkedContinuation,true)
})

test('file.hash reads bounded chunks and allows another event-loop turn before completion',async t=>{
  const chunkLimit=1024*1024, data=Buffer.alloc(2*chunkLimit+17,0xa5), path=fixture(t,data)
  const counts=[]
  let turn, progressed=false
  interceptReads(t,path,{afterRead(position,count,length){
    assert.ok(length<=chunkLimit)
    counts.push(count)
    if (position===0) turn=new Promise(resolve=>setImmediate(()=>{ progressed=true; resolve() }))
  }})
  try {
    const result=await invoke('file.hash',{path})
    assert.equal(progressed,true,'the hash returned before the scheduled event-loop turn')
    assert.ok(counts.length>=3 && counts.every(count=>count>0 && count<=chunkLimit))
    assert.equal(counts.reduce((sum,count)=>sum+count,0),data.length)
    assert.deepEqual(result,{size:data.length,sha256:digest(data)})
  } finally { await turn }
})

test('file.hash checks the path after closing its asynchronous handle',async t=>{
  const path=fixture(t), preserved=join(dirname(path),'retained.bin'), open=fs.promises.open
  let closed=false
  t.mock.method(fs.promises,'open',async (...args)=>{
    const handle=await open(...args)
    const close=handle.close.bind(handle)
    t.mock.method(handle,'close',async ()=>{
      await close()
      fs.renameSync(path,preserved)
      closed=true
    })
    return handle
  })
  await assert.rejects(invoke('file.hash',{path}),{code:'FILE_CHANGED'})
  assert.equal(closed,true)
  assert.deepEqual(fs.readFileSync(preserved),original)
})

test('file.hash caps concurrent work and closes handles even on permission failure',async t=>{
  const path=fixture(t), open=fs.promises.open
  const {promise:gate,resolve:release}=Promise.withResolvers()
  const handles=[]
  let deny=true
  t.mock.method(fs.promises,'open',async (...args)=>{
    const handle=await open(...args)
    handles.push(handle)
    const read=handle.read.bind(handle)
    t.mock.method(handle,'read',async (...readArgs)=>{
      await gate
      if (deny) throw Object.assign(new Error('private filesystem detail'),{code:'EACCES'})
      return read(...readArgs)
    })
    return handle
  })
  const ongoing=Promise.allSettled([invoke('file.hash',{path}),invoke('file.hash',{path})])
  try { await assert.rejects(invoke('file.hash',{path}),{code:'HASH_BUSY'}) }
  finally { release(); await ongoing }
  assert.equal(handles.length,2)
  for (const result of await ongoing) {
    assert.equal(result.status,'rejected')
    assert.equal(result.reason.code,'EACCES')
    assert.equal(result.reason.message,'EACCES')
  }
  assert.ok(handles.every(handle=>handle.fd===-1))
  deny=false
  assert.deepEqual(await invoke('file.hash',{path}),{size:original.length,sha256:digest(original)})
  assert.ok(handles.every(handle=>handle.fd===-1))
})

test('stable reads preserve hard links, BOM and UTF-8 boundaries, and hash empty files',async t=>{
  const text='\uFEFFA🌙Z', data=Buffer.from(text), path=fixture(t,data)
  const hardlink=join(dirname(path),'linked.bin'), empty=join(dirname(path),'empty.bin')
  fs.linkSync(path,hardlink)
  fs.writeFileSync(empty,'',{flag:'wx'})
  assert.deepEqual(await invoke('file.hash',{path:hardlink}),{size:data.length,sha256:digest(data)})
  assert.deepEqual(await invoke('file.read',{path:hardlink,length:5}),{
    offset:0,encoding:'utf8',size:data.length,bytes:4,eof:false,data:'\uFEFFA'
  })
  assert.deepEqual(await invoke('file.read',{path:hardlink,offset:4,length:4}),{
    offset:4,encoding:'utf8',size:data.length,bytes:4,eof:false,data:'🌙'
  })
  assert.deepEqual(await invoke('file.hash',{path:empty}),{size:0,sha256:digest('')})
  assert.deepEqual(await invoke('file.read',{path:empty,offset:10,encoding:'base64'}),{
    offset:10,encoding:'base64',size:0,bytes:0,eof:true,data:''
  })
})
