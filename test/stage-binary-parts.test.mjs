import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { tools, FileGuardRefusal, filePostcondition } from '../src/tools.mjs'

const handler='file.stage_binary_parts'
const max=1024*1024
const nonce='89abcdef01234567'.repeat(2)
const worker=fileURLToPath(new URL('../src/main.mjs',import.meta.url))
const machine='Stage-Parts-Fixture'
const hash=data=>createHash('sha256').update(data).digest('hex')
const tool=id=>tools.find(entry=>entry.id===id)
const present=path=>fs.lstatSync(path,{throwIfNoEntry:false})!==undefined

function payload(size,seed=17) {
  const data=Buffer.allocUnsafe(size)
  for (let i=0;i<size;i++) data[i]=(i*seed+(i>>>8)+seed)%256
  return data
}

function fixture(t,candidateSize=max+37,originalSize=257,prefix='stage-parts-') {
  const root=fs.mkdtempSync(join(fs.realpathSync(tmpdir()),prefix))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50}))
  const target=join(root,'target.bin'), original=payload(originalSize,11), candidate=payload(candidateSize,23)
  fs.writeFileSync(target,original)
  const sha256=hash(candidate), expectedSha256=hash(original)
  const args={path:target,size:candidate.length,sha256,expectedSha256}
  const parts=[]
  for (let i=0,offset=0;offset<candidate.length;i++,offset+=max) {
    const bytes=candidate.subarray(offset,Math.min(offset+max,candidate.length))
    const path=join(root,`transfer-${sha256}-${i}.part`)
    fs.writeFileSync(path,bytes)
    parts.push({path,bytes})
  }
  const folder=join(root,'.twin-'+nonce)
  const stage=(context={nonce})=>tool(handler).invoke(args,context)
  return {root,target,original,candidate,args,parts,folder,stage}
}

async function rejected(promise,code,guard) {
  await assert.rejects(promise,error=>error?.code===code && (!guard || error instanceof FileGuardRefusal))
}

function expectedReceipt(f) {
  const {path,expectedSha256,sha256}=f.args
  const tag=hash(JSON.stringify([path,expectedSha256,sha256,nonce,'file.stage_binary_parts']))
  return {stageId:nonce+expectedSha256+tag,expectedSha256,sha256,bytes:f.candidate.length}
}

test('file.stage_binary_parts exposes the exact closed schema and inclusive size bounds',async t=>{
  const entry=tool(handler)
  assert.equal(entry?.readOnly,false)
  assert.deepEqual(entry.inputSchema.required,['path','size','sha256','expectedSha256'])
  assert.deepEqual(Object.keys(entry.inputSchema.properties),entry.inputSchema.required)
  assert.equal(entry.inputSchema.additionalProperties,false)
  assert.deepEqual(entry.inputSchema.properties.size,{type:'integer',minimum:max,maximum:16*max})
  const invalid=fixture(t,max)
  for (const input of [{...invalid.args,size:max-1},{...invalid.args,size:16*max+1},
    {...invalid.args,extra:true},{...invalid.args,sha256:'A'.repeat(64)}]) {
    await rejected(tool(handler).invoke(input,{nonce}),'INVALID_INPUT',true)
  }
  for (const size of [max,16*max]) {
    const f=fixture(t,size,301,'stage-parts-boundary-')
    const receipt=await f.stage()
    assert.deepEqual(receipt,expectedReceipt(f))
    assert.deepEqual(filePostcondition({handler,request:{args:f.args},nonce}),receipt)
    assert.deepEqual(fs.readFileSync(f.target),f.original)
    assert.deepEqual(fs.readFileSync(join(f.folder,'candidate')),f.candidate)
    for (const part of f.parts) assert.deepEqual(fs.readFileSync(part.path),part.bytes)
    await tool('file.discard').invoke({path:f.target,stageId:receipt.stageId})
  }
})

test('large stage remains ordinary durable apply, rollback, recovery and discard evidence',async t=>{
  const f=fixture(t,max+73,max+19)
  const receipt=await f.stage()
  assert.deepEqual(fs.readFileSync(f.target),f.original)
  const apply={path:f.target,stageId:receipt.stageId,expectedSha256:f.args.expectedSha256,sha256:f.args.sha256}
  await tool('file.apply').invoke(apply)
  assert.deepEqual(fs.readFileSync(f.target),f.candidate)
  await tool('file.rollback').invoke({path:f.target,stageId:receipt.stageId,expectedSha256:f.args.sha256})
  assert.deepEqual(fs.readFileSync(f.target),f.original)
  const held=join(f.folder,'held-'+'a'.repeat(32))
  fs.renameSync(f.target,held)
  assert.deepEqual(await tool('file.recover').invoke({path:f.target,stageId:receipt.stageId}),
    {recovered:true,sha256:f.args.expectedSha256,stageReviewRequired:true})
  assert.deepEqual(fs.readFileSync(f.target),f.original)
  assert.deepEqual(fs.readFileSync(held),f.original)
})

test('hostile parts, cross-part changes and protected inputs refuse before staging',async t=>{
  {
    const f=fixture(t)
    fs.writeFileSync(f.parts.at(-1).path,f.parts.at(-1).bytes.subarray(1))
    await rejected(f.stage(),'HASH_MISMATCH',true)
    assert.equal(present(f.folder),false)
    assert.deepEqual(fs.readFileSync(f.target),f.original)
  }
  {
    const f=fixture(t)
    const alias=join(f.root,'part-alias')
    fs.linkSync(f.parts[0].path,alias)
    await rejected(f.stage(),'UNSAFE_PATH',true)
    assert.equal(present(f.folder),false)
  }
  {
    const f=fixture(t)
    await rejected(f.stage({nonce,protectedPath:path=>path===f.parts[0].path}),'PROTECTED_STATE',true)
    assert.equal(present(f.folder),false)
  }
  {
    const f=fixture(t)
    const read=fs.readSync
    let calls=0
    t.mock.method(fs,'readSync',(fd,...args)=>{
      const count=read(fd,...args)
      if (++calls===3) fs.writeFileSync(f.parts[0].path,Buffer.alloc(max,7))
      return count
    })
    await rejected(f.stage(),'FILE_CHANGED',true)
    assert.equal(present(f.folder),false)
    assert.deepEqual(fs.readFileSync(f.target),f.original)
    t.mock.restoreAll()
  }
})

test('target races and stage tampering never change the destination through staging',async t=>{
  {
    const f=fixture(t)
    const read=fs.readSync
    let calls=0
    t.mock.method(fs,'readSync',(fd,...args)=>{
      const count=read(fd,...args)
      if (++calls===3) fs.writeFileSync(f.target,'racing owner')
      return count
    })
    await rejected(f.stage(),'FILE_CHANGED',true)
    assert.equal(fs.readFileSync(f.target,'utf8'),'racing owner')
    assert.equal(present(f.folder),false)
    t.mock.restoreAll()
  }
  {
    const f=fixture(t)
    const receipt=await f.stage()
    const candidate=join(f.folder,'candidate')
    fs.writeFileSync(candidate,Buffer.alloc(f.candidate.length,3))
    await rejected(tool('file.apply').invoke({path:f.target,stageId:receipt.stageId,
      expectedSha256:f.args.expectedSha256,sha256:f.args.sha256}),'HASH_MISMATCH')
    assert.deepEqual(fs.readFileSync(f.target),f.original)
  }
})

function workerFixture(t,compact) {
  const f=fixture(t,max+29,193,'stage-parts-wire-')
  f.state=join(f.root,'state')
  f.compact=compact
  return f
}

async function withWorker(f,use) {
  const env={...process.env}
  delete env.TWIN_SESSION_CHANNEL
  const child=spawn(process.execPath,[worker,'--machine',machine,'--state',f.state,'--no-jobs',...(f.compact?['--compact']:[])],
    {cwd:f.root,env,stdio:['pipe','pipe','pipe'],windowsHide:true,timeout:20_000,killSignal:'SIGKILL'})
  let id=0, stderr=''
  child.stderr.setEncoding('utf8').on('data',chunk=>{stderr+=chunk})
  const closed=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})))
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
  const messages=lines[Symbol.asyncIterator]()
  async function request(method,params) {
    const requestId=++id
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:requestId,method,params})+'\n')
    const {value,done}=await messages.next()
    assert.ok(!done && typeof value==='string' && value.length<16_384)
    const reply=JSON.parse(value)
    assert.equal(reply.id,requestId)
    assert.equal(reply.error,undefined)
    return reply.result
  }
  async function call(mode,name,args,operationId,error) {
    const result=await request('tools/call',{name:'capabilities.'+(f.compact?'define':mode),arguments:{
      ref:'host.'+name,...(f.compact && mode!=='describe' && {mode}),...(args && {args}),
      ...(operationId && {operationId,target:machine})
    }})
    const value=result.structuredContent
    assert.equal(!!result.isError,!!error)
    if (error) assert.deepEqual(value,{code:error})
    return value
  }
  try {
    await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'stage-parts-test',version:'1'}})
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    await use({describe:()=>call('describe',handler),run:(name,args,op,error)=>call('run',name,args,op,error)})
  } finally {
    child.stdin.end()
    const ended=await closed
    lines.close()
    assert.deepEqual(ended,{code:0,signal:null},stderr)
    assert.equal(stderr,'')
  }
}

for (const compact of [false,true]) {
  test(`settled part stage replays after restart without parts (${compact?'compact':'standard'})`,{timeout:35_000},async t=>{
    const f=workerFixture(t,compact)
    let receipt
    await withWorker(f,async rpc=>{
      const description=await rpc.describe()
      assert.equal(description.handler,handler)
      assert.deepEqual(description.inputSchema.required,['path','size','sha256','expectedSha256'])
      receipt=await rpc.run(handler,f.args,'stage-large')
      assert.equal(receipt.bytes,f.candidate.length)
      assert.deepEqual(fs.readFileSync(f.target),f.original)
    })
    for (const part of f.parts) fs.unlinkSync(part.path)
    await withWorker(f,async rpc=>{
      assert.ok(isDeepStrictEqual(await rpc.run(handler,f.args,'stage-large'),receipt))
      assert.ok(f.parts.every(part=>!present(part.path)))
      assert.deepEqual(await rpc.run('file.apply',{path:f.target,stageId:receipt.stageId,
        expectedSha256:f.args.expectedSha256,sha256:f.args.sha256},'apply-large'),
        {sha256:f.args.sha256,rolledBack:false})
      assert.deepEqual(fs.readFileSync(f.target),f.candidate)
      assert.deepEqual(await rpc.run('file.rollback',{path:f.target,stageId:receipt.stageId,
        expectedSha256:f.args.sha256},'rollback-large'),{sha256:f.args.expectedSha256,rolledBack:true})
      assert.deepEqual(fs.readFileSync(f.target),f.original)
      assert.deepEqual(await rpc.run('file.discard',{path:f.target,stageId:receipt.stageId},'discard-large'),{discarded:true})
    })
  })
}