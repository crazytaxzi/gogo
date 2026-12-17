import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { tools, FileGuardRefusal, filePrecondition, filePostcondition } from '../src/tools.mjs'

const hash=data=>createHash('sha256').update(data).digest('hex')
const handler='file.stage_binary'
const tool=id=>tools.find(entry=>entry.id===id)
const nonce='0123456789abcdef'.repeat(2)
const before=Buffer.from([255,0,128,1,0])
const after=Buffer.from([251,255,0,253,252,0,223])
const max=1024*1024

function fixture(t,original=before,candidate=after) {
  const root=fs.mkdtempSync(join(fs.realpathSync(tmpdir()),'binary-stage-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}))
  const path=join(root,'fixture.bin'), folder=join(root,'.twin-'+nonce)
  fs.writeFileSync(path,original)
  const args={path,contentBase64:candidate.toString('base64'),expectedSha256:hash(original),sha256:hash(candidate)}
  function stage(input=args) { return tool(handler).invoke(input,{nonce}) }
  function observe(input=args) { return filePostcondition({handler,request:{args:input},nonce}) }
  async function refuse(input,code) {
    await assert.rejects(stage(input),err=>err instanceof FileGuardRefusal && err.code===code && err.message===code)
    assert.equal(fs.existsSync(folder),false)
    assert.deepEqual(fs.readFileSync(path),original)
  }
  return {root,path,folder,args,stage,observe,refuse}
}

test('file.stage_binary exposes a closed write schema and requires all four fields',async t=>{
  const entry=tool(handler)
  assert.equal(entry?.readOnly,false)
  const {required,properties,additionalProperties}=entry.inputSchema
  assert.equal(additionalProperties,false)
  assert.deepEqual(required,['path','contentBase64','expectedSha256','sha256'])
  assert.deepEqual(Object.keys(properties),required)
  assert.deepEqual(properties.contentBase64,{type:'string',minLength:0,maxLength:1398104})
  const {args,refuse}=fixture(t)
  for (const field of required) {
    const input={...args}
    delete input[field]
    await refuse(input,'INVALID_INPUT')
  }
  for (const fields of [{content:'private'},{contentBase64:null},{sha256:'A'.repeat(64)},
    {expectedSha256:'x'.repeat(64)},{path:'relative'}]) await refuse({...args,...fields},'INVALID_INPUT')
})

test('binary staging binds a durable nonce, returns metadata only and supports apply, rollback and discard',async t=>{
  const {args,path,folder,stage,observe}=fixture(t)
  const {expectedSha256,sha256}=args
  assert.equal(filePrecondition(handler,args),null)
  const receipt=await stage()
  const stageId=nonce+expectedSha256+hash(JSON.stringify([path,expectedSha256,sha256,nonce]))
  assert.deepEqual(receipt,{stageId,expectedSha256,sha256,bytes:after.length})
  assert.deepEqual(observe(),receipt)
  await assert.rejects(stage(),{code:'EEXIST'})
  assert.deepEqual(observe(),receipt)
  assert.deepEqual(fs.readdirSync(folder).sort(),['candidate','original'])
  assert.deepEqual(fs.readFileSync(path),before)
  assert.deepEqual(fs.readFileSync(join(folder,'candidate')),after)
  const apply={path,stageId,expectedSha256,sha256}
  fs.writeFileSync(path,'changed')
  await assert.rejects(tool('file.apply').invoke(apply),{code:'HASH_MISMATCH'})
  assert.equal(fs.readFileSync(path,'utf8'),'changed')
  fs.writeFileSync(path,before)
  await tool('file.apply').invoke(apply)
  assert.deepEqual(fs.readFileSync(path),after)
  await tool('file.rollback').invoke({path,stageId,expectedSha256:sha256})
  assert.deepEqual(fs.readFileSync(path),before)
  await tool('file.discard').invoke({path,stageId})
  assert.equal(fs.existsSync(folder),false)
})

test('binary input must be canonical standard base64, including unused bits',async t=>{
  const {args,refuse}=fixture(t)
  for (const contentBase64 of ['A','Zg','Zg=','Zg===','Zh==','Zm9=','Zm8','Zg==\n',' Zg==','Z g==',
    '\tZg==','-w==','_w==','Zg==YQ==','====','A=AA','Zg\0=','☃☃☃☃','A'.repeat(1398105)]) {
    await refuse({...args,contentBase64},'INVALID_INPUT')
  }
  await refuse({...args,sha256:hash(before)},'HASH_MISMATCH')
  await refuse({...args,expectedSha256:hash(after)},'HASH_MISMATCH')
  await refuse({...args,contentBase64:before.toString('base64'),sha256:hash(before)},'NO_CHANGE')
})

test('binary staging handles empty files and enforces decoded size on both sides',async t=>{
  for (const [oldSize,newSize] of [[0,max],[max,0],[1,2],[2,3]]) {
    const candidate=Buffer.alloc(newSize,255)
    const {stage,folder,observe}=fixture(t,Buffer.alloc(oldSize),candidate)
    const receipt=await stage()
    assert.equal(receipt.bytes,newSize)
    assert.deepEqual(fs.readFileSync(join(folder,'candidate')),candidate)
    assert.deepEqual(observe(),receipt)
  }
  for (const [oldSize,newSize] of [[max+1,0],[0,max+1],[0,max+2]]) {
    const {args,refuse}=fixture(t,Buffer.alloc(oldSize),Buffer.alloc(newSize))
    assert.ok(args.contentBase64.length<=1398104)
    await refuse(args,'FILE_TOO_LARGE')
  }
})

test('binary staging refuses missing, unsafe and non-file destinations',async t=>{
  const {args,root,refuse}=fixture(t)
  await refuse({...args,path:join(root,'missing')},'ENOENT')
  await refuse({...args,path:root},'NOT_FILE')
  await refuse({...args,path:join(root,'.twin-secret')},'UNSAFE_PATH')
  const link=join(root,'redirect')
  fs.symlinkSync(root,link,'junction')
  await refuse({...args,path:join(link,'fixture.bin')},'UNSAFE_PATH')
})

test('binary postcondition refuses partial or altered stages and never recreates evidence',async t=>{
  const {stage,observe,args,folder,path}=fixture(t)
  assert.throws(()=>observe(),{code:'ENOENT'})
  const {stageId}=await stage()
  const candidate=join(folder,'candidate'), original=join(folder,'original')
  assert.throws(()=>observe({...args,sha256:hash(before)}))
  assert.throws(()=>observe({...args,contentBase64:'Zh=='}))
  const unknown=join(folder,'unexpected')
  fs.writeFileSync(unknown,'extra')
  assert.throws(()=>observe(),{code:'OPERATION_UNKNOWN'})
  fs.unlinkSync(unknown)
  fs.writeFileSync(original,'tampered')
  assert.throws(()=>observe(),{code:'HASH_MISMATCH'})
  fs.writeFileSync(original,before)
  fs.writeFileSync(candidate,after.subarray(1))
  assert.throws(()=>observe(),{code:'HASH_MISMATCH'})
  await assert.rejects(tool('file.apply').invoke({path,stageId,expectedSha256:args.expectedSha256,sha256:args.sha256}),
    {code:'HASH_MISMATCH'})
  fs.writeFileSync(candidate,after)
  fs.linkSync(candidate,join(folder,'alias'))
  assert.throws(()=>observe(),{code:'UNSAFE_STAGE'})
  fs.unlinkSync(candidate)
  assert.throws(()=>observe(),{code:'UNSAFE_STAGE'})
  assert.equal(fs.existsSync(candidate),false)
  assert.deepEqual(fs.readFileSync(path),before)
})

for (const mutation of ['extra file','hardlink']) {
  test('live binary staging rejects and preserves evidence of a concurrent '+mutation,async t=>{
    const {stage,observe,folder,path,root}=fixture(t)
    const write=fs.writeFileSync
    const candidate=join(folder,'candidate')
    const extra=join(folder,'unexpected'), alias=join(root,'outside')
    t.mock.method(fs,'writeFileSync',(name,...rest)=>{
      write(name,...rest)
      if (name!==candidate) return
      if (mutation==='hardlink') fs.linkSync(candidate,alias)
      else write(extra,'other owner')
    })
    const code=mutation==='hardlink'?'UNSAFE_STAGE':'OPERATION_UNKNOWN'
    await assert.rejects(stage(),error=>!(error instanceof FileGuardRefusal) && error.code===code)
    assert.throws(()=>observe(),{code})
    assert.deepEqual(fs.readFileSync(path),before)
    assert.deepEqual(fs.readFileSync(join(folder,'original')),before)
    assert.deepEqual(fs.readFileSync(candidate),after)
    if (mutation==='hardlink') assert.equal(fs.lstatSync(alias).nlink,2)
    else assert.equal(fs.readFileSync(extra,'utf8'),'other owner')
  })
}

test('binary write failures after mutation cannot be reported as preflight refusals',async t=>{
  const {stage,folder,path}=fixture(t)
  const write=fs.writeFileSync
  t.mock.method(fs,'writeFileSync',(name,...rest)=>{
    if (name===join(folder,'candidate')) {
      write(join(folder,'unexpected'),'other owner')
      throw Object.assign(new Error('private'),{code:'EACCES'})
    }
    return write(name,...rest)
  })
  await assert.rejects(stage(),error=>!(error instanceof FileGuardRefusal) &&
    error.code==='EACCES' && error.message==='EACCES')
  assert.equal(fs.readFileSync(join(folder,'unexpected'),'utf8'),'other owner')
  assert.deepEqual(fs.readFileSync(join(folder,'original')),before)
  assert.deepEqual(fs.readFileSync(path),before)
})

test('binary interrupted apply can restore the original through existing recovery',async t=>{
  const {stage,path,folder}=fixture(t)
  const {stageId}=await stage()
  const held=join(folder,'held-'+'a'.repeat(32))
  fs.renameSync(path,held)
  assert.deepEqual(await tool('file.recover').invoke({path,stageId}),
    {recovered:true,sha256:hash(before),stageReviewRequired:true})
  assert.deepEqual(fs.readFileSync(path),before)
  assert.deepEqual(fs.readFileSync(held),before)
})

test('file.stage retains text previews and rejects a non-UTF-8 original',async t=>{
  const {args,path}=fixture(t)
  const text=tool('file.stage')
  await assert.rejects(text.invoke({path,expectedSha256:args.expectedSha256,content:'new'}),{code:'INVALID_UTF8'})
  fs.writeFileSync(path,'old')
  const input={path,expectedSha256:hash('old'),content:'new'}
  const receipt=await text.invoke(input,{nonce})
  assert.equal(receipt.diff.removed.preview,'old')
  assert.equal(receipt.diff.added.preview,'new')
  assert.deepEqual(filePostcondition({handler:'file.stage',request:{args:input},nonce}),receipt)
})
