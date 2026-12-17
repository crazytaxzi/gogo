import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { FileGuardRefusal, filePrecondition, releaseRecoveryProof, tools } from '../src/tools.mjs'

const partSize=1024*1024
const maximum=16*partSize
const handler='file.assemble_binary'
const tool=id=>tools.find(entry=>entry.id===id)
const nonce='0123456789abcdef'.repeat(2)
const digest=data=>createHash('sha256').update(data).digest('hex')

function plan(t,size=partSize+1) {
  const root=fs.mkdtempSync(join(fs.realpathSync(tmpdir()),'twin-assembly-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}))
  const path=join(root,'output.bin')
  const full=createHash('sha256')
  const chunks=Array.from({length:Math.ceil(size/partSize)},(_,index)=>{
    const chunk=Buffer.alloc(Math.min(partSize,size-index*partSize),255-index)
    chunk[0]=128+index
    chunk[chunk.length-1]=index
    full.update(chunk)
    return chunk
  })
  const sha256=full.digest('hex')
  const args={path,size,sha256}
  const parts=chunks.map((_,index)=>join(root,`transfer-${sha256}-${index}.part`))
  function populate() {
    parts.forEach((part,index)=>fs.writeFileSync(part,chunks[index],{flag:'wx',mode:0o600}))
  }
  function assemble(input=args,protectedPath) {
    return tool(handler).invoke(input,{nonce,precondition:filePrecondition(handler,input),protectedPath})
  }
  async function refuse(code,input=args,protectedPath) {
    const before=fs.readdirSync(root).sort()
    await assert.rejects(assemble(input,protectedPath),error=>
      error instanceof FileGuardRefusal && error.code===code && error.message===code)
    assert.deepEqual(fs.readdirSync(root).sort(),before)
  }
  return {root,path,args,parts,chunks,populate,assemble,refuse}
}

test('assembly exposes the closed creation schema and refuses invalid input before effects',async t=>{
  const entry=tool(handler)
  const create=tool('file.create_binary')
  assert.equal(entry?.handler,handler)
  assert.equal(entry.readOnly,false)
  assert.deepEqual(entry.inputSchema,{
    type:'object',properties:{
      path:create.inputSchema.properties.path,
      size:{type:'integer',minimum:partSize+1,maximum},
      sha256:create.inputSchema.properties.sha256
    },required:['path','size','sha256'],additionalProperties:false
  })
  const {args,refuse}=plan(t)
  for (const key of Object.keys(args)) {
    const incomplete={...args}
    delete incomplete[key]
    await refuse('INVALID_INPUT',incomplete)
  }
  for (const input of [{path:'relative.bin'},{size:partSize},{size:maximum+1},
    {size:partSize+1.5},{size:String(partSize+1)},{sha256:'F'.repeat(64)},
    {sha256:'g'.repeat(64)},{parts:[]}]) await refuse('INVALID_INPUT',{...args,...input})
})

for (const size of [partSize+1,maximum]) {
  test(`assembly publishes exactly ${size} bytes from native-created parts and leaves every source intact`,async t=>{
    const {root,path,args,parts,chunks,assemble}=plan(t,size)
    const create=tool('file.create_binary')
    for (const [index,part] of parts.entries()) {
      const chunk=chunks[index]
      const input={path:part,contentBase64:chunk.toString('base64'),sha256:digest(chunk)}
      const partNonce=(index+1).toString(16).padStart(32,'0')
      const precondition=filePrecondition(create.id,input)
      assert.deepEqual(await create.invoke(input,{nonce:partNonce,precondition}),
        {created:true,bytes:chunk.length,sha256:input.sha256})
      releaseRecoveryProof({handler:create.id,request:{args:input},nonce:partNonce,precondition})
    }
    const extras=[join(root,`transfer-${args.sha256}-00.part`),
      join(root,`transfer-${args.sha256}-${parts.length}.part`),
      join(root,`transfer-${'d'.repeat(64)}-0.part`)]
    for (const name of extras) fs.writeFileSync(name,'unrelated fixture')
    const sources=[...parts,...extras].map(name=>basename(name))
    const original=fs.openSync
    const open=t.mock.method(fs,'openSync',(name,...rest)=>original(name,...rest))
    const precondition=filePrecondition(handler,args)
    assert.deepEqual(await assemble(),{created:true,bytes:size,sha256:args.sha256})
    assert.ok(open.mock.calls.every(call=>!extras.includes(call.arguments[0])),
      'an out-of-range or noncanonical part was opened')
    open.mock.restore()

    const stat=fs.lstatSync(path)
    assert.ok(stat.isFile() && stat.size===size)
    const assembled=createHash('sha256')
    for await (const chunk of fs.createReadStream(path)) assembled.update(chunk)
    assert.equal(assembled.digest('hex'),args.sha256)
    releaseRecoveryProof({handler,request:{args},nonce,precondition})
    assert.equal(fs.lstatSync(path).nlink,1)
    assert.deepEqual(fs.readdirSync(root).sort(),[...sources,basename(path)].sort())
    for (const [index,part] of parts.entries()) {
      assert.equal(fs.lstatSync(part).nlink,1)
      assert.ok(fs.readFileSync(part).equals(chunks[index]),'an assembly part changed')
    }
    for (const name of extras) assert.equal(fs.readFileSync(name,'utf8'),'unrelated fixture')
  })
}

test('missing, mis-sized and tampered parts refuse without publishing or deleting anything',async t=>{
  const {path,parts,chunks,populate,refuse}=plan(t)
  populate()
  const [first,last]=parts
  fs.unlinkSync(last)
  await refuse('ENOENT')
  fs.writeFileSync(last,Buffer.alloc(0))
  await refuse('HASH_MISMATCH')
  fs.writeFileSync(last,Buffer.alloc(2,0xff))
  await refuse('HASH_MISMATCH')
  fs.writeFileSync(last,chunks[1])
  fs.truncateSync(first,partSize-1)
  await refuse('HASH_MISMATCH')
  const tampered=Buffer.from(chunks[0])
  tampered[partSize-1]^=1
  fs.writeFileSync(first,tampered)
  await refuse('HASH_MISMATCH')
  assert.equal(fs.existsSync(path),false)
  assert.ok(fs.readFileSync(first).equals(tampered))
  assert.ok(fs.readFileSync(last).equals(chunks[1]))
})

test('part directories, symlinks and additional hardlinks are refused without changing them',async t=>{
  const {root,path,parts,chunks,populate,refuse}=plan(t)
  populate()
  const last=parts[1], redirect=join(root,'redirect')
  fs.unlinkSync(last)
  fs.mkdirSync(last)
  await refuse('NOT_FILE')
  fs.renameSync(last,redirect)
  fs.symlinkSync(redirect,last,'junction')
  await refuse('UNSAFE_PATH')
  assert.equal(fs.lstatSync(last).isSymbolicLink(),true)
  assert.deepEqual(fs.readdirSync(redirect),[])
  fs.renameSync(last,join(root,'retained-link'))
  fs.writeFileSync(last,chunks[1])
  const alias=join(root,'alias.part')
  fs.linkSync(last,alias)
  await refuse('UNSAFE_PATH')
  assert.equal(fs.lstatSync(last).nlink,2)
  assert.ok(fs.readFileSync(last).equals(chunks[1]) && fs.readFileSync(alias).equals(chunks[1]))
  assert.equal(fs.existsSync(path),false)
})

test('a part reported as owned by a different POSIX user is refused',{skip:!process.getuid},async t=>{
  const {path,parts,chunks,populate,refuse}=plan(t)
  populate()
  const lstat=fs.lstatSync
  t.mock.method(fs,'lstatSync',(name,options)=>{
    const result=lstat(name,options)
    if (name===parts[1] && options?.bigint) result.uid=BigInt(process.getuid())+1n
    return result
  })
  await refuse('UNSAFE_PATH')
  assert.equal(fs.existsSync(path),false)
  assert.ok(fs.readFileSync(parts[1]).equals(chunks[1]))
})

test('a protected derived part is refused before it is opened',async t=>{
  const {args,path,parts,chunks,populate,refuse}=plan(t)
  populate()
  const original=fs.openSync
  const open=t.mock.method(fs,'openSync',(name,...rest)=>original(name,...rest))
  await refuse('PROTECTED_STATE',args,name=>name===parts[1])
  assert.ok(open.mock.calls.every(call=>call.arguments[0]!==parts[1]),'protected part was opened')
  open.mock.restore()
  assert.equal(fs.existsSync(path),false)
  assert.ok(fs.readFileSync(parts[1]).equals(chunks[1]))
})

for (const [reading,index] of [['its own descriptor',0],['the next part',1]]) {
  test(`a part changed while reading ${reading} prevents publication`,async t=>{
    const {path,parts,chunks,populate,refuse}=plan(t)
    populate()
    const part=parts[0]
    const open=fs.openSync, read=fs.readSync
    let descriptor, changed=false
    t.mock.method(fs,'openSync',(name,...rest)=>{
      const fd=open(name,...rest)
      if (name===parts[index]) descriptor=fd
      return fd
    })
    t.mock.method(fs,'readSync',(fd,...rest)=>{
      const bytes=read(fd,...rest)
      if (fd===descriptor && bytes>0 && !changed) {
        fs.utimesSync(part,946684800,946684800)
        changed=true
      }
      return bytes
    })
    await refuse('FILE_CHANGED')
    assert.equal(changed,true)
    assert.equal(fs.existsSync(path),false)
    assert.ok(fs.readFileSync(part).equals(chunks[0]))
  })
}

test('a pre-existing destination is refused without being replaced or reading parts',async t=>{
  const {path,parts,chunks,populate,refuse}=plan(t)
  populate()
  const old=Buffer.from([0,0xff,0x80,1])
  fs.writeFileSync(path,old,{flag:'wx',mode:0o600})
  const before=fs.lstatSync(path,{bigint:true})
  const original=fs.openSync
  const open=t.mock.method(fs,'openSync',(name,...rest)=>original(name,...rest))
  await refuse('EEXIST')
  assert.ok(open.mock.calls.every(call=>!parts.includes(call.arguments[0])),'a part was opened for an existing target')
  open.mock.restore()
  const after=fs.lstatSync(path,{bigint:true})
  assert.ok(before.dev===after.dev && before.ino===after.ino && before.mtimeNs===after.mtimeNs)
  assert.ok(fs.readFileSync(path).equals(old))
  assert.ok(fs.readFileSync(parts[0]).equals(chunks[0]))
})
