import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync,
  writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const worker=fileURLToPath(new URL('../src/main.mjs',import.meta.url))
const machine='Assembly-Fixture'
const assembly='file.assemble_binary'
const partBytes=1024*1024
const original=Buffer.alloc(partBytes+97)
for (let i=0;i<original.length;i++) original[i]=(i*17+(i>>>8))%256
const marker='synthetic-private-assembly-payload'
original.write(marker)
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const sha256=digest(original)
const rootPrefix='twin-assemble-wire-'
const privatePayload=[marker,original.subarray(0,48).toString('base64')]
const privateValues=[...privatePayload,rootPrefix]
const privateTail=Math.max(...privateValues.map(value=>value.length))
const exposed=text=>privateValues.some(value=>text.includes(value))
const metadata=bytes=>({sha256:digest(bytes),size:bytes.length})
const receipt=bytes=>({created:true,sha256:digest(bytes),bytes:bytes.length})
const present=path=>lstatSync(path,{throwIfNoEntry:false})!==undefined

function fixture(t) {
  const root=mkdtempSync(join(realpathSync(tmpdir()),rootPrefix))
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}))
  const state=join(root,'state'), files=join(root,'transfer')
  mkdirSync(files,{mode:0o700})
  const parts=[original.subarray(0,partBytes),original.subarray(partBytes)].map((bytes,index)=>{
    const path=join(files,`transfer-${sha256}-${index}.part`)
    return {path,bytes,operationId:'publish-part-'+index,
      args:{path,contentBase64:bytes.toString('base64'),sha256:digest(bytes)}}
  })
  const path=join(files,'assembled.bin')
  return {root,state,files,path,parts,assemble:{path,size:original.length,sha256}}
}

function parse(text,label) {
  try { return JSON.parse(text) }
  catch { assert.fail(label+' was not valid JSON') }
}

async function withWorker(f,compact,use) {
  const env={...process.env}
  delete env.TWIN_SESSION_CHANNEL
  const child=spawn(process.execPath,[worker,'--machine',machine,'--state',f.state,'--no-jobs',...(compact?['--compact']:[])],
    {cwd:f.root,env,stdio:['pipe','pipe','pipe'],windowsHide:true,timeout:15_000,killSignal:'SIGKILL'})
  let failed=false, stderrLeak=false, tail='', id=0
  child.on('error',()=>{failed=true})
  child.stdin.on('error',()=>{failed=true})
  child.stderr.setEncoding('utf8').on('data',chunk=>{
    const text=tail+chunk
    stderrLeak ||= exposed(text)
    tail=text.slice(-privateTail)
  })
  const closed=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})))
  const output=createInterface({input:child.stdout,crlfDelay:Infinity})
  const messages=output[Symbol.asyncIterator]()

  async function request(method,params) {
    const requestId=++id
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:requestId,method,params})+'\n')
    const {value,done}=await messages.next().catch(()=>assert.fail('worker reply stream failed'))
    assert.ok(!done && !failed && typeof value==='string','assembly worker did not return a reply')
    assert.ok(value.length<16_384 && !exposed(value),'assembly reply exposed private data or exceeded the test bound')
    const reply=parse(value,'worker reply')
    assert.ok(reply?.jsonrpc==='2.0' && reply.id===requestId && !reply.error && reply.result,'unexpected assembly RPC envelope')
    return reply.result
  }

  async function call(mode,handler,args,operationId,error) {
    const result=await request('tools/call',{name:'capabilities.'+(compact?'define':mode),arguments:{
      ref:'host.'+handler,...(compact && mode!=='describe' && {mode}),...(args && {args}),
      ...(operationId && {operationId,target:machine})
    }})
    const label=operationId??mode+' '+handler
    const value=result.structuredContent
    assert.ok(result.content?.length===1 && typeof result.content[0].text==='string' &&
      isDeepStrictEqual(parse(result.content[0].text,label),value),label+' returned inconsistent result content')
    assert.ok(!!result.isError===!!error,label+' returned an unexpected status')
    if (error) assert.ok(isDeepStrictEqual(value,{code:error}),label+' did not return '+error)
    return value
  }

  try {
    const hello=await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},
      clientInfo:{name:'assemble-binary-regression',version:'1'}})
    assert.ok(hello.protocolVersion==='2025-11-25' && hello.serverInfo?.name==='Twin '+machine,'wrong assembly worker identity')
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    await use({describe:()=>call('describe',assembly),
      read:(handler,args,error)=>call('read',handler,args,undefined,error),
      run:(handler,args,op,error)=>call('run',handler,args,op,error)})
  } finally {
    child.stdin.end()
    const {code,signal}=await closed
    output.close()
    assert.ok(!failed && code===0 && signal===null,'assembly worker shutdown failed')
    assert.ok(!stderrLeak,'assembly worker diagnostics exposed private data')
  }
}

function checkReceipt(actual,bytes) {
  assert.ok(isDeepStrictEqual(actual,receipt(bytes)),'assembly or part did not return exact creation metadata')
}

function checkFile(path,bytes) {
  const stat=lstatSync(path)
  assert.ok(stat.isFile() && stat.nlink===1 && readFileSync(path).equals(bytes),'assembly fixture bytes or link count changed unexpectedly')
}

function noProof(f) {
  assert.ok(readdirSync(f.files).every(name=>!name.startsWith('.twin-create-') && !name.startsWith('.twin-pending-')),
    'assembly left a publication proof behind')
}

async function status(rpc,operationId,handler,declined) {
  const value=await rpc.read('operation.status',{operationId})
  const fields=['completedAt','createdAt','operationId','revision','state','target','tool']
  if (declined) fields.push('declined')
  assert.ok(value && isDeepStrictEqual(Object.keys(value).sort(),fields.sort()) && value.operationId===operationId &&
    value.target===machine && value.tool===handler && value.state==='COMPLETED' && value.declined===declined &&
    typeof value.revision==='string' && /^[a-f0-9]{64}$/.test(value.revision) &&
    [value.createdAt,value.completedAt].every(time=>typeof time==='string' && time.length===24 && Number.isFinite(Date.parse(time))),
    'unexpected durable receipt status')
  return value
}

async function checkHash(rpc,path,bytes) {
  assert.ok(isDeepStrictEqual(await rpc.read('file.hash',{path}),metadata(bytes)),'file hash did not match the expected bytes')
}

function checkStorePrivacy(f) {
  const files=readdirSync(f.state,{recursive:true,withFileTypes:true})
    .filter(entry=>entry.isFile()).map(entry=>join(entry.parentPath,entry.name))
  const witnesses=readdirSync(f.root).filter(file=>file.startsWith('state.write-witness.sqlite'))
    .map(file=>join(f.root,file))
  assert.ok(files.length && witnesses.length,'assembly state or witness store missing')
  for (const file of [...files,...witnesses]) {
    const bytes=readFileSync(file)
    assert.ok(!privatePayload.some(value=>bytes.includes(value)),'assembly state retained plaintext binary data')
  }
}

for (const compact of [false,true]) {
  const profile=compact?'compact':'standard'
  test(`file.assemble_binary resumes part delivery and replays receipts through real stdio restarts (${profile})`,{timeout:40_000},async t=>{
    const f=fixture(t)
    const [first,last]=f.parts
    const {path,assemble}=f
    const finalOp='publish-assembly', missingOp='missing-part', digestOp='tampered-part'
    const extra=join(f.files,`transfer-${sha256}-2.part`), extraBytes=Buffer.from([255,7])
    const existing=join(f.files,'owner-existing.bin'), ownerBytes=Buffer.from([0,129,7,255])
    let partStatus, missingStatus, badDigestStatus, finalStatus

    await withWorker(f,compact,async rpc=>{
      const described=await rpc.describe()
      const schema=described?.inputSchema
      assert.ok(described?.handler===assembly && described.target===machine && described.readOnly===false &&
        schema?.type==='object' && schema.additionalProperties===false &&
        isDeepStrictEqual(schema.required,['path','size','sha256']) &&
        isDeepStrictEqual(Object.keys(schema.properties).sort(),['path','sha256','size']) &&
        isDeepStrictEqual(schema.properties.size,{type:'integer',minimum:partBytes+1,maximum:16*partBytes}),
        'assembly did not expose the closed write schema')
      await rpc.read(assembly,assemble,'READ_ONLY_REQUIRED')
      for (const [index,args] of [{...assemble,size:partBytes},{...assemble,size:16*partBytes+1},
        {...assemble,sha256:sha256.toUpperCase()},{...assemble,parts:[first.path,last.path]}].entries()) {
        await rpc.run(assembly,args,'invalid-'+index,'INVALID_INPUT')
      }
      assert.ok(readdirSync(f.files).length===0,'invalid or read-mode assembly had a filesystem effect')
      checkReceipt(await rpc.run('file.create_binary',first.args,first.operationId),first.bytes)
      partStatus=await status(rpc,first.operationId,'file.create_binary')
      await checkHash(rpc,first.path,first.bytes)
      await rpc.run(assembly,assemble,missingOp,'ENOENT')
      missingStatus=await status(rpc,missingOp,assembly,'ENOENT')
      assert.ok(!present(path) && !present(last.path),'a missing part unexpectedly created a file')
      noProof(f)
    })

    await withWorker(f,compact,async rpc=>{
      assert.ok(isDeepStrictEqual(await status(rpc,first.operationId,'file.create_binary'),partStatus),
        'published part receipt changed across restart')
      checkReceipt(await rpc.run('file.create_binary',first.args,first.operationId),first.bytes)
      checkReceipt(await rpc.run('file.create_binary',last.args,last.operationId),last.bytes)
      for (const {path,bytes} of f.parts) await checkHash(rpc,path,bytes)
      writeFileSync(extra,extraBytes)
      await rpc.run(assembly,assemble,missingOp,'ENOENT')
      assert.ok(isDeepStrictEqual(await status(rpc,missingOp,assembly,'ENOENT'),missingStatus) && !present(path),
        'repair of the missing part changed its prior refusal')

      writeFileSync(last.path,last.bytes.subarray(1))
      await rpc.run(assembly,assemble,'truncated-part','HASH_MISMATCH')
      const tampered=Buffer.from(last.bytes)
      tampered[0]^=1
      writeFileSync(last.path,tampered)
      await rpc.run(assembly,assemble,digestOp,'HASH_MISMATCH')
      badDigestStatus=await status(rpc,digestOp,assembly,'HASH_MISMATCH')
      assert.ok(!present(path),'a mismatched part caused final publication')
      noProof(f)
      writeFileSync(last.path,last.bytes)
      await rpc.run(assembly,assemble,digestOp,'HASH_MISMATCH')
      assert.ok(isDeepStrictEqual(await status(rpc,digestOp,assembly,'HASH_MISMATCH'),badDigestStatus) && !present(path),
        'repair of the digest changed its prior refusal')

      writeFileSync(existing,ownerBytes)
      await rpc.run(assembly,{...assemble,path:existing},'existing-target','EEXIST')
      checkFile(existing,ownerBytes)
      checkReceipt(await rpc.run(assembly,assemble,finalOp),original)
      finalStatus=await status(rpc,finalOp,assembly)
      await checkHash(rpc,path,original)
      checkFile(path,original)
      for (const part of f.parts) checkFile(part.path,part.bytes)
      checkFile(extra,extraBytes)
      noProof(f)
    })
    checkStorePrivacy(f)

    for (const part of f.parts) unlinkSync(part.path)
    writeFileSync(path,ownerBytes)
    await withWorker(f,compact,async rpc=>{
      assert.ok(isDeepStrictEqual(await status(rpc,finalOp,assembly),finalStatus),'assembly receipt changed across restart')
      await rpc.run(assembly,assemble,digestOp,'HASH_MISMATCH')
      assert.ok(isDeepStrictEqual(await status(rpc,digestOp,assembly,'HASH_MISMATCH'),badDigestStatus),
        'durable hash refusal changed across restart')
      const alternate=join(f.files,'conflicting.bin')
      await rpc.run(assembly,{...assemble,path:alternate},finalOp,'OPERATION_CONFLICT')
      assert.ok(!present(alternate),'a conflicting assembly request created a file')
      checkReceipt(await rpc.run(assembly,assemble,finalOp),original)
      checkFile(path,ownerBytes)
      unlinkSync(path)
      checkReceipt(await rpc.run(assembly,assemble,finalOp),original)
      assert.ok(!present(path) && f.parts.every(part=>!present(part.path)),'late retry recreated a removed file')
      checkFile(existing,ownerBytes)
      checkFile(extra,extraBytes)
      noProof(f)
    })
    checkStorePrivacy(f)
  })
}
