import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const worker=fileURLToPath(new URL('../src/main.mjs',import.meta.url))
const machine='Create-Fixture'
const ref='host.file.create_binary'
const canary='synthetic-private-create-canary'
const payload=Buffer.concat([Buffer.from([255,0,128,1]),Buffer.from(canary),Buffer.from([0,251])])
const maxBytes=1024*1024
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const args=(path,bytes=payload)=>({path,contentBase64:bytes.toString('base64'),sha256:digest(bytes)})
const created=bytes=>({created:true,sha256:digest(bytes),bytes:bytes.length})
const hidden=[canary,payload.toString('base64')]
const maxPrivateLength=Math.max(...hidden.map(value=>value.length))
const leaked=text=>hidden.some(value=>text.includes(value))
const present=path=>lstatSync(path,{throwIfNoEntry:false})!==undefined

function fixture(t) {
  const root=mkdtempSync(join(realpathSync(tmpdir()),'twin-binary-create-'))
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}))
  const state=join(root,'state'), files=join(root,'files')
  mkdirSync(files)
  return {root,state,files}
}

// All failures are reported with fixed labels, including malformed replies and worker stderr.
function parse(text,label) {
  try { return JSON.parse(text) }
  catch { assert.fail(label+' was not valid JSON') }
}

async function withWorker(f,compact,run) {
  const env={...process.env}
  delete env.TWIN_SESSION_CHANNEL
  const child=spawn(process.execPath,[worker,'--machine',machine,'--state',f.state,'--no-jobs',...(compact?['--compact']:[])],
    {cwd:f.root,env,stdio:['pipe','pipe','pipe'],windowsHide:true,timeout:15_000,killSignal:'SIGKILL'})
  let failed=false, stderrLeak=false, stderrTail='', id=0
  child.on('error',()=>{failed=true})
  child.stdin.on('error',()=>{failed=true})
  child.stderr.setEncoding('utf8').on('data',chunk=>{
    const text=stderrTail+chunk
    stderrLeak ||= leaked(text)
    stderrTail=text.slice(-maxPrivateLength)
  })
  const closed=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})))
  const output=createInterface({input:child.stdout,crlfDelay:Infinity})
  const messages=output[Symbol.asyncIterator]()

  async function request(method,params) {
    const requestId=++id
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:requestId,method,params})+'\n')
    const {value,done}=await messages.next().catch(()=>assert.fail('worker reply stream failed'))
    assert.ok(!done && !failed && typeof value==='string','worker did not return a reply')
    assert.ok(value.length<16_384 && !leaked(value),'worker reply exposed payload data or exceeded the test bound')
    const reply=parse(value,'worker reply')
    assert.ok(reply?.jsonrpc==='2.0' && reply.id===requestId && !reply.error && reply.result,'unexpected RPC envelope')
    return reply.result
  }

  async function invoke(mode,tool,input,label,operationId,errors) {
    const response=await request('tools/call',{name:'capabilities.'+(compact?'define':mode),arguments:{
      ref:tool,...(compact && mode!=='describe' && {mode}),...(input && {args:input}),
      ...(operationId && {operationId,target:machine})
    }})
    const value=response.structuredContent
    assert.ok(response.content?.length===1 && typeof response.content[0].text==='string' &&
      isDeepStrictEqual(parse(response.content[0].text,label),value),label+' returned inconsistent content')
    assert.ok(!!response.isError===!!errors,label+' returned an unexpected status')
    if (errors) {
      assert.ok(value && Object.keys(value).length===1 && errors.includes(value.code),
        label+' did not return '+errors.join(' or '))
    }
    return value
  }

  try {
    const hello=await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},
      clientInfo:{name:'create-binary-regression',version:'1'}})
    assert.ok(hello.protocolVersion==='2025-11-25' && hello.serverInfo?.name==='Twin '+machine,'wrong worker identity')
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    await run({
      describe:()=>invoke('describe',ref,undefined,'describe file.create_binary'),
      create:(input,op,errors)=>invoke('run',ref,input,op,op,errors),
      read:(tool,input,errors)=>invoke('read','host.'+tool,input,tool,undefined,errors)
    })
  } finally {
    child.stdin.end()
    const {code,signal}=await closed
    output.close()
    assert.ok(!failed && code===0 && signal===null,'worker shutdown failed')
    assert.ok(!stderrLeak,'worker diagnostics exposed payload data')
  }
}

function checkReceipt(value,bytes) {
  assert.ok(isDeepStrictEqual(value,created(bytes)),'create did not return exact metadata')
}

function checkFile(path,bytes) {
  const stat=lstatSync(path)
  assert.ok(stat.isFile() && stat.nlink===1 && readFileSync(path).equals(bytes),
    'created file bytes or link count are wrong')
}

function checkNoProof(files) {
  assert.ok(readdirSync(files).every(name=>!name.startsWith('.twin-create-') && !name.startsWith('.twin-pending-')),
    'create proof was left behind')
}

function checkStorePrivacy({root,state}) {
  const stateFiles=readdirSync(state,{recursive:true,withFileTypes:true})
    .filter(entry=>entry.isFile()).map(entry=>join(entry.parentPath,entry.name))
  const witnesses=readdirSync(root).filter(name=>name.startsWith('state.write-witness.sqlite'))
    .map(name=>join(root,name))
  assert.ok(stateFiles.length && witnesses.length,'temporary operation or witness store missing')
  for (const path of [...stateFiles,...witnesses]) {
    const bytes=readFileSync(path)
    assert.ok(!hidden.some(value=>bytes.includes(value)),'binary payload was retained in plaintext in a state store')
  }
}

for (const compact of [false,true]) {
  const profile=compact?'compact':'standard'
  test(`file.create_binary refuses unsafe or invalid requests before filesystem effects (${profile})`,{timeout:25_000},async t=>{
    const f=fixture(t)
    const path=join(f.files,'new.bin'), existing=join(f.files,'existing.bin'), alias=join(f.files,'existing-copy.bin')
    const directory=join(f.files,'directory'), junction=join(f.files,'redirect')
    const original=Buffer.from([0,255,1,128])
    writeFileSync(existing,original)
    linkSync(existing,alias)
    mkdirSync(directory)
    symlinkSync(directory,junction,'junction')
    const baseline=readdirSync(f.files).sort()
    const input=args(path)
    const oversized=args(path,Buffer.alloc(maxBytes+1,255))
    const fields=['path','contentBase64','sha256']
    const exists=['EEXIST','UNSAFE_PATH']
    await withWorker(f,compact,async rpc=>{
      const shape=await rpc.describe()
      assert.ok(shape?.handler==='file.create_binary' && shape.readOnly===false && shape.target===machine,
        'file.create_binary write capability missing')
      const schema=shape.inputSchema
      assert.ok(schema?.type==='object' && schema.additionalProperties===false &&
        isDeepStrictEqual([...schema.required].sort(),fields.toSorted()) &&
        isDeepStrictEqual(Object.keys(schema.properties).sort(),fields.toSorted()) &&
        isDeepStrictEqual(schema.properties.contentBase64,{type:'string',minLength:0,maxLength:1_398_104}),
        'create has the wrong closed input schema')
      await rpc.read('file.create_binary',input,['READ_ONLY_REQUIRED'])
      assert.ok(!present(path),'read mode created a file')
      checkNoProof(f.files)
      for (const field of fields) {
        const incomplete={...input}
        delete incomplete[field]
        await rpc.create(incomplete,'missing-'+field,['INVALID_INPUT'])
      }
      const invalid=[
        [{...input,expectedSha256:input.sha256},['INVALID_INPUT']],
        [{...input,contentBase64:'Zh=='},['INVALID_INPUT']],
        [{...input,contentBase64:' Zg=='},['INVALID_INPUT']],
        [{...input,contentBase64:'-w=='},['INVALID_INPUT']],
        [{...input,contentBase64:'Zg'},['INVALID_INPUT']],
        [{...input,sha256:'F'.repeat(64)},['INVALID_INPUT']],
        [{...input,sha256:digest(original)},['HASH_MISMATCH']],
        [oversized,['FILE_TOO_LARGE']],
        [args('relative.bin'),['INVALID_INPUT']],
        [args(f.files+sep+'.'+sep+'non-normalized.bin'),['INVALID_INPUT']],
        [args(path+sep),['INVALID_INPUT']],
        [args(path+'\0'),['INVALID_INPUT']],
        [args(join(f.files,'.twin-forbidden')),['UNSAFE_PATH']],
        [args(join(f.files,'.twin-redirect','new.bin')),['UNSAFE_PATH']],
        [args(join(f.files,'missing','new.bin')),['ENOENT','ENOTDIR']],
        [args(join(existing,'new.bin')),['ENOENT','ENOTDIR']],
        [args(existing),exists],[args(alias),exists],[args(directory),exists],[args(junction),exists],
        [args(join(junction,'new.bin')),['UNSAFE_PATH']],
        [args(join(f.state,'operations.sqlite')),['PROTECTED_STATE']]
      ]
      if (process.platform==='win32') {
        for (const name of ['NUL.txt','file.','file ','fixture~1.bin']) {
          invalid.push([args(join(f.files,name)),['UNSAFE_PATH']])
        }
        invalid.push([args(existing+':private-stream'),['INVALID_INPUT']])
      }
      for (const [i,[request,errors]] of invalid.entries()) {
        await rpc.create(request,'guard-'+i,errors)
      }
      assert.ok(isDeepStrictEqual(readdirSync(f.files).sort(),baseline) && readdirSync(directory).length===0,
        'a rejected operation changed the temporary directory')
      const first=lstatSync(existing,{bigint:true}), second=lstatSync(alias,{bigint:true})
      assert.ok(first.ino===second.ino && first.nlink===2n && lstatSync(junction).isSymbolicLink() &&
        readFileSync(existing).equals(original) && readFileSync(alias).equals(original),
        'a rejected operation changed the existing file or link')
      checkNoProof(f.files)
    })
  })

  test(`file.create_binary replays durable receipts after restart and owner changes (${profile})`,{timeout:40_000},async t=>{
    const f=fixture(t)
    const path=join(f.files,'new café.bin'), input=args(path)
    const op='publish-binary', ownerEdit=Buffer.from([129,0,17])
    let recorded
    await withWorker(f,compact,async rpc=>{
      assert.ok(!present(path),'destination already exists')
      checkReceipt(await rpc.create(input,op),payload)
      checkFile(path,payload)
      assert.ok(isDeepStrictEqual(await rpc.read('file.hash',{path}),{sha256:input.sha256,size:payload.length}),
        'created binary did not match the observed digest')
      recorded=await rpc.read('operation.status',{operationId:op})
      assert.ok(recorded && isDeepStrictEqual(Object.keys(recorded).sort(),[
        'completedAt','createdAt','operationId','revision','state','target','tool'
      ]) && recorded.operationId===op && recorded.state==='COMPLETED' && recorded.tool==='file.create_binary' &&
        recorded.target===machine && typeof recorded.revision==='string' && /^[a-f0-9]{64}$/.test(recorded.revision) &&
        [recorded.createdAt,recorded.completedAt].every(time=>typeof time==='string' && time.length===24 && Number.isFinite(Date.parse(time))),
        'invalid completed creation receipt status')
      const empty=join(f.files,'empty.bin')
      checkReceipt(await rpc.create(args(empty,Buffer.alloc(0)),'publish-empty'),Buffer.alloc(0))
      checkFile(empty,Buffer.alloc(0))
      if (!compact) {
        const limit=join(f.files,'limit.bin'), maximum=Buffer.alloc(maxBytes,255)
        checkReceipt(await rpc.create(args(limit,maximum),'publish-limit'),maximum)
        checkFile(limit,maximum)
      }
      checkNoProof(f.files)
    })
    checkStorePrivacy(f)

    await withWorker(f,compact,async rpc=>{
      assert.ok(isDeepStrictEqual(await rpc.read('operation.status',{operationId:op}),recorded),'receipt changed across restart')
      checkReceipt(await rpc.create(input,op),payload)
      checkFile(path,payload)
      const other=join(f.files,'conflicting.bin')
      await rpc.create(args(other),op,['OPERATION_CONFLICT'])
      await rpc.create(args(path,ownerEdit),op,['OPERATION_CONFLICT'])
      assert.ok(!present(other),'operation ID conflict created another file')
      checkFile(path,payload)

      writeFileSync(path,ownerEdit)
      checkReceipt(await rpc.create(input,op),payload)
      checkFile(path,ownerEdit)
      unlinkSync(path)
      checkReceipt(await rpc.create(input,op),payload)
      assert.ok(!present(path),'late retry recreated the removed file')
      checkNoProof(f.files)
    })

    await withWorker(f,compact,async rpc=>{
      checkReceipt(await rpc.create(input,op),payload)
      assert.ok(!present(path),'retry after restart recreated the removed file')
      assert.ok(isDeepStrictEqual(await rpc.read('operation.status',{operationId:op}),recorded),'receipt changed after late retries')
      checkNoProof(f.files)
    })
    checkStorePrivacy(f)
  })
}
