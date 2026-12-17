// Rehearse binary replacement and assembly with disposable packaged stdio workers.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, normalize, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const stage='packaged-transfer'
const version='2025-11-25'
const readBudget=2048
const deadline=performance.now()+90_000
const sha256=data=>createHash('sha256').update(data).digest('hex')

function regularFile(path) {
  assert(lstatSync(path).isFile())
  assert.equal(relative(path,realpathSync.native(path)),'')
}

function verifyPe(path) {
  regularFile(path)
  const fd=openSync(path,'r')
  try {
    const dos=Buffer.alloc(64)
    assert.equal(readSync(fd,dos,0,dos.length,0),dos.length)
    assert.equal(dos.readUInt16LE(0),0x5a4d)
    const offset=dos.readUInt32LE(60)
    const size=fstatSync(fd).size
    const headers=Buffer.alloc(26)
    assert(offset>=dos.length && offset<=1024*1024 && offset+headers.length<=size)
    assert.equal(readSync(fd,headers,0,headers.length,offset),headers.length)
    assert.equal(headers.readUInt32LE(0),0x4550)
    assert(headers.readUInt16LE(6)>0 && (headers.readUInt16LE(22)&2)!==0)
    const optionalSize=headers.readUInt16LE(20)
    assert(optionalSize>=2 && offset+24+optionalSize+40*headers.readUInt16LE(6)<=size)
    assert([0x10b,0x20b].includes(headers.readUInt16LE(24)))
  } finally { closeSync(fd) }
}

function packageLayout() {
  const exe=process.argv[2]
  assert(process.platform==='win32' && process.argv.length===3 &&
    /^[A-Za-z]:\\/.test(exe) && normalize(exe)===exe && basename(exe)==='Sentionce.Service.exe')
  const device=/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/i
  for (const part of exe.slice(3).split('\\')) {
    assert(!/[\x00-\x1f<>:"|?*]|[ .]$/.test(part) &&
      !device.test(part.split('.')[0].replace(/ +$/,'')))
  }
  const root=dirname(exe), node=join(root,'runtime','node.exe'), main=join(root,'src','main.mjs')
  verifyPe(exe)
  verifyPe(node)
  regularFile(main)
  return {node,main}
}

async function bounded(promise,ms,limit=deadline) {
  let timer
  try {
    return await Promise.race([promise,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('timeout')),Math.max(0,Math.min(ms,limit-performance.now())))
    })])
  } finally { clearTimeout(timer) }
}

async function* replies(output) {
  let pending=Buffer.alloc(0)
  for await (const chunk of output) {
    pending=Buffer.concat([pending,chunk])
    let end
    while ((end=pending.indexOf(10))!==-1) {
      assert(end<=16*1024)
      const frame=pending.subarray(0,end+1)
      pending=pending.subarray(end+1)
      yield frame
    }
    assert(pending.length<=16*1024)
  }
  assert.equal(pending.length,0)
}

async function cycle(pkg,side,compact,exercise) {
  const args=[pkg.main,'--machine',side.machine,'--state',side.state,'--no-jobs']
  if (compact) args.push('--compact')
  const env={TEMP:side.root,TMP:side.root,TMPDIR:side.root}
  if (process.platform==='win32') env.SystemRoot=process.env.SystemRoot
  const child=spawn(pkg.node,args,{cwd:side.root,env,windowsHide:true,stdio:['pipe','pipe','ignore']})
  const closed=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})))
  let failed=false, interrupted=false, dropped=false, sequence=0
  child.on('error',()=>{failed=true})
  child.stdin.on('error',()=>{failed=true})
  child.stdout.on('error',()=>{failed=true})
  const frames=replies(child.stdout)
  const decoder=new TextDecoder('utf8',{fatal:true})

  function send(message) {
    assert(!failed && !dropped && !interrupted)
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n')
  }
  async function rpc(method,params={},budget) {
    const id=++sequence
    send({id,method,params})
    const {value:frame,done}=await bounded(frames.next(),8000)
    assert(!done && (!budget || frame.length<=budget))
    const reply=JSON.parse(decoder.decode(frame))
    assert(reply.jsonrpc==='2.0' && reply.id===id && reply.result && !reply.error)
    return reply.result
  }
  function call(mode,tool,input,operationId,budget) {
    const args={ref:'host.'+tool,args:input}
    if (compact) args.mode=mode
    if (operationId) Object.assign(args,{operationId,target:side.machine})
    if (budget) args.maxResponseBytes=budget
    return {name:'capabilities.'+(compact?'define':mode),arguments:args}
  }
  async function invoke(mode,tool,input,operationId,budget) {
    const result=await rpc('tools/call',call(mode,tool,input,operationId,budget),budget)
    assert(!result.isError && result.structuredContent && result.content.length===1)
    assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent)
    return result.structuredContent
  }
  try {
    const hello=await rpc('initialize',{protocolVersion:version,capabilities:{},
      clientInfo:{name:'Transfer verifier',version:'1'}})
    assert(hello.protocolVersion===version && hello.serverInfo.name==='Twin '+side.machine)
    send({method:'notifications/initialized'})
    const {tools}=await rpc('tools/list')
    assert.deepEqual(tools.map(tool=>tool.name).sort(),(compact?['define','search']:
      ['describe','read','run','search']).map(mode=>'capabilities.'+mode))
    await exercise({
      read:(tool,input,budget)=>invoke('read',tool,input,undefined,budget),
      run:(tool,input,id)=>invoke('run',tool,input,id),
      drop:(tool,input,id)=>{
        send({id:++sequence,method:'tools/call',params:call('run',tool,input,id)})
        dropped=true
      },
      interrupt:()=>{
        assert(child.kill('SIGKILL'))
        interrupted=true
      }
    })
    // Drain the wire without parsing a dropped reply. The next worker must
    // recover its durable receipt independently of this connection.
    if (!interrupted) child.stdin.end()
    const drain=(async()=>{
      let unread=0
      for await (const _ of frames) unread++
      assert.equal(unread,dropped?1:0)
    })()
    const [{code,signal}]=await bounded(Promise.all([closed,drain]),8000)
    if (interrupted) assert(code!==0)
    else assert(!failed && code===0 && signal===null)
  } finally {
    if (child.exitCode===null && child.signalCode===null && !child.killed) child.kill('SIGKILL')
    child.stdin.destroy()
    child.stdout.destroy()
    await bounded(closed,4000,Infinity)
  }
}

async function observe(predicate) {
  const stop=Math.min(performance.now()+8000,deadline)
  do {
    try { if (predicate()) return }
    catch (error) { if (error.code!=='ENOENT') throw error }
    await delay(20)
  } while (performance.now()<stop)
  assert.fail()
}

async function receipt(client,id,tool,machine) {
  const claim=await client.read('operation.status',{operationId:id})
  assert(claim.operationId===id && claim.target===machine && claim.tool===tool &&
    claim.state==='COMPLETED' && !claim.declined)
  return claim
}

async function transfer(pkg,work) {
  function side(name) {
    const root=join(work,name), state=join(root,'state')
    mkdirSync(state,{recursive:true,mode:0o700})
    return {root,state,machine:'Transfer-'+name,path:join(root,'fixture.bin')}
  }
  const source=side('source'), destination=side('destination')
  const initial=Buffer.from([0xff,0x00,0x80,0x12,0x88,0x00])
  const fixture=Buffer.from(Array.from({length:8197},(_,i)=>(i*73^(i>>>3)^0xa5)&255))
  const sourceHash=sha256(fixture), initialHash=sha256(initial)
  writeFileSync(source.path,fixture,{flag:'wx'})
  writeFileSync(destination.path,initial,{flag:'wx'})
  const pages=[]
  let offset=0
  async function page(client) {
    const result=await client.read('file.read',{path:source.path,offset,length:2048,encoding:'base64'},readBudget)
    const bytes=Buffer.from(result.data,'base64')
    assert(result.offset===offset && result.size===fixture.length && result.encoding==='base64' &&
      bytes.length===result.bytes && bytes.length>0 && bytes.length<=2048 && bytes.toString('base64')===result.data)
    offset+=bytes.length
    assert(offset<=fixture.length && result.eof===(offset===fixture.length))
    pages.push(bytes)
  }
  await cycle(pkg,source,false,async client=>{
    assert.equal((await client.read('file.hash',{path:source.path})).sha256,sourceHash)
    await page(client)
    assert(offset>0 && offset<fixture.length)
    client.interrupt()
  })
  await cycle(pkg,source,true,async client=>{
    while (offset<fixture.length) await page(client)
    assert.equal((await client.read('file.hash',{path:source.path})).sha256,sourceHash)
  })
  const candidate=Buffer.concat(pages)
  assert(candidate.equals(fixture) && sha256(candidate)===sourceHash)

  const stagedArgs={path:destination.path,expectedSha256:initialHash,sha256:sourceHash,
    contentBase64:candidate.toString('base64')}
  const stagedFiles=()=>readdirSync(destination.root).filter(name=>name.startsWith('.twin-'))
  const unchanged=(bytes=initial)=>assert(readFileSync(destination.path).equals(bytes))
  let staged,stagedFolder,apply,appliedClaim,rollback,discard
  await cycle(pkg,destination,false,async client=>{
    assert.equal((await client.read('file.hash',{path:destination.path})).sha256,initialHash)
    assert.equal(stagedFiles().length,0)
    client.drop('file.stage_binary',stagedArgs,'stage')
    await observe(()=>{
      const folders=stagedFiles()
      assert(folders.length<=1)
      if (!folders.length) return false
      stagedFolder=folders[0]
      return readFileSync(join(destination.root,stagedFolder,'candidate')).equals(candidate)
    })
    unchanged()
  })
  await cycle(pkg,destination,true,async client=>{
    const claim=await receipt(client,'stage','file.stage_binary',destination.machine)
    staged=await client.run('file.stage_binary',stagedArgs,'stage')
    assert.match(staged.stageId,/^[a-f0-9]{160}$/)
    assert.deepEqual(staged,{stageId:staged.stageId,expectedSha256:initialHash,sha256:sourceHash,bytes:candidate.length})
    assert.equal(stagedFolder,'.twin-'+staged.stageId.slice(0,32))
    assert.deepEqual(await receipt(client,'stage','file.stage_binary',destination.machine),claim)
    assert.deepEqual(stagedFiles(),[stagedFolder])
    unchanged()
    apply={path:destination.path,stageId:staged.stageId,expectedSha256:initialHash,sha256:sourceHash}
    client.drop('file.apply',apply,'apply')
    await observe(()=>readFileSync(destination.path).equals(candidate))
  })
  await cycle(pkg,destination,false,async client=>{
    appliedClaim=await receipt(client,'apply','file.apply',destination.machine)
    assert.deepEqual(await client.run('file.apply',apply,'apply'),{sha256:sourceHash,rolledBack:false})
    assert.deepEqual(await receipt(client,'apply','file.apply',destination.machine),appliedClaim)
    assert.equal((await client.read('file.hash',{path:destination.path})).sha256,sourceHash)
    unchanged(candidate)
    discard={path:destination.path,stageId:staged.stageId}
    rollback={...discard,expectedSha256:sourceHash}
    assert.deepEqual(await client.run('file.rollback',rollback,'rollback'),{sha256:initialHash,rolledBack:true})
    unchanged()
    assert.deepEqual(await client.run('file.discard',discard,'discard'),{discarded:true})
    assert.equal(stagedFiles().length,0)
  })
  await cycle(pkg,destination,true,async client=>{
    const original=lstatSync(destination.path,{bigint:true})
    for (const [tool,args,id,result] of [
      ['file.stage_binary',stagedArgs,'stage',staged],
      ['file.apply',apply,'apply',{sha256:sourceHash,rolledBack:false}],
      ['file.rollback',rollback,'rollback',{sha256:initialHash,rolledBack:true}],
      ['file.discard',discard,'discard',{discarded:true}]
    ]) {
      assert.deepEqual(await client.run(tool,args,id),result)
      unchanged()
      const current=lstatSync(destination.path,{bigint:true})
      assert(current.dev===original.dev && current.ino===original.ino)
      assert.equal(stagedFiles().length,0)
    }
    assert.deepEqual(await receipt(client,'apply','file.apply',destination.machine),appliedClaim)
    assert.equal((await client.read('file.hash',{path:destination.path})).sha256,initialHash)
  })
}

async function stageParts(pkg,work) {
  const root=join(work,'stage-parts'), state=join(root,'state')
  mkdirSync(state,{recursive:true,mode:0o700})
  const side={root,state,machine:'Transfer-stage-parts'}
  const partBytes=1024*1024
  const candidate=Buffer.alloc(partBytes+83)
  for (let i=0;i<candidate.length;i++) candidate[i]=(i*29^(i>>>4)^0x5a)&255
  const original=Buffer.from([0xff,0x00,0x80,0x19,0x01])
  const path=join(root,'destination.bin'), candidateHash=sha256(candidate), originalHash=sha256(original)
  writeFileSync(path,original,{flag:'wx'})
  const stageArgs={path,size:candidate.length,sha256:candidateHash,expectedSha256:originalHash}
  const parts=[candidate.subarray(0,partBytes),candidate.subarray(partBytes)].map((bytes,index)=>{
    const path=join(root,`transfer-${candidateHash}-${index}.part`), digest=sha256(bytes)
    return {bytes,path,id:`stage-part-${index}`,args:{path,sha256:digest,contentBase64:bytes.toString('base64')}}
  })
  function check(path,bytes) {
    const stat=lstatSync(path,{bigint:true})
    assert(stat.isFile() && stat.nlink===1n && readFileSync(path).equals(bytes))
    return {dev:stat.dev,ino:stat.ino}
  }
  async function deliver(client,part) {
    assert.deepEqual(await client.run('file.create_binary',part.args,part.id),
      {created:true,bytes:part.bytes.length,sha256:part.args.sha256})
    check(part.path,part.bytes)
  }
  let stageReceipt, stageClaim, identities
  await cycle(pkg,side,false,async client=>{
    await deliver(client,parts[0])
    assert.equal(lstatSync(parts[1].path,{throwIfNoEntry:false}),undefined)
    check(path,original)
  })
  await cycle(pkg,side,true,async client=>{
    await deliver(client,parts[1])
    identities=parts.map(part=>check(part.path,part.bytes))
    client.drop('file.stage_binary_parts',stageArgs,'stage-parts')
  })
  const folders=readdirSync(root).filter(name=>/^\.twin-[a-f0-9]{32}$/.test(name))
  assert.equal(folders.length,1)
  const folder=join(root,folders[0])
  assert(readFileSync(join(folder,'candidate')).equals(candidate))
  check(path,original)
  for (const [index,part] of parts.entries()) {
    assert.deepEqual(check(part.path,part.bytes),identities[index])
    rmSync(part.path)
  }
  await cycle(pkg,side,false,async client=>{
    stageClaim=await receipt(client,'stage-parts','file.stage_binary_parts',side.machine)
    stageReceipt=await client.run('file.stage_binary_parts',stageArgs,'stage-parts')
    assert.match(stageReceipt.stageId,/^[a-f0-9]{160}$/)
    assert.deepEqual(stageReceipt,{stageId:stageReceipt.stageId,expectedSha256:originalHash,
      sha256:candidateHash,bytes:candidate.length})
    assert(parts.every(part=>lstatSync(part.path,{throwIfNoEntry:false})===undefined))
    assert.deepEqual(await client.run('file.apply',{path,stageId:stageReceipt.stageId,
      expectedSha256:originalHash,sha256:candidateHash},'stage-parts-apply'),
      {sha256:candidateHash,rolledBack:false})
    check(path,candidate)
    assert.deepEqual(await client.run('file.rollback',{path,stageId:stageReceipt.stageId,
      expectedSha256:candidateHash},'stage-parts-rollback'),{sha256:originalHash,rolledBack:true})
    check(path,original)
    assert.deepEqual(await client.run('file.discard',{path,stageId:stageReceipt.stageId},'stage-parts-discard'),
      {discarded:true})
    assert.equal(lstatSync(folder,{throwIfNoEntry:false}),undefined)
  })
  await cycle(pkg,side,true,async client=>{
    assert.deepEqual(await receipt(client,'stage-parts','file.stage_binary_parts',side.machine),stageClaim)
    assert.deepEqual(await client.run('file.stage_binary_parts',stageArgs,'stage-parts'),stageReceipt)
    check(path,original)
    assert(parts.every(part=>lstatSync(part.path,{throwIfNoEntry:false})===undefined))
    assert.equal(lstatSync(folder,{throwIfNoEntry:false}),undefined)
  })
}

async function assemble(pkg,work) {
  const root=join(work,'assembly'), state=join(root,'state')
  mkdirSync(state,{recursive:true,mode:0o700})
  const side={root,state,machine:'Transfer-assembly'}
  const partBytes=1024*1024
  const fixture=Buffer.alloc(partBytes+97)
  for (let i=0;i<fixture.length;i++) fixture[i]=(i*73^(i>>>3)^0xa5)&255
  const path=join(root,'assembled.bin'), sha256Full=sha256(fixture)
  const assembly={path,size:fixture.length,sha256:sha256Full}
  const expected={created:true,bytes:fixture.length,sha256:sha256Full}
  const parts=[fixture.subarray(0,partBytes),fixture.subarray(partBytes)].map((bytes,index)=>{
    const path=join(root,`transfer-${sha256Full}-${index}.part`), digest=sha256(bytes)
    return {bytes,path,id:`assembly-part-${index}`,args:{path,sha256:digest,contentBase64:bytes.toString('base64')}}
  })
  const [first,last]=parts
  const id='assemble'
  const noProof=()=>assert(!readdirSync(root).some(name=>name.startsWith('.twin-')))
  const absent=path=>assert.equal(lstatSync(path,{throwIfNoEntry:false}),undefined)
  function checkFile(path,bytes) {
    const stat=lstatSync(path,{bigint:true})
    assert(stat.isFile() && stat.nlink===1n && readFileSync(path).equals(bytes))
    return {dev:stat.dev,ino:stat.ino}
  }
  async function checkHash(client,path,bytes) {
    assert.deepEqual(await client.read('file.hash',{path},readBudget),{size:bytes.length,sha256:sha256(bytes)})
  }
  async function deliverPart(client,part) {
    assert.deepEqual(await client.run('file.create_binary',part.args,part.id),
      {created:true,bytes:part.bytes.length,sha256:part.args.sha256})
    await checkHash(client,part.path,part.bytes)
    checkFile(part.path,part.bytes)
    return receipt(client,part.id,'file.create_binary',side.machine)
  }

  let firstClaim,lastClaim,partIdentities
  await cycle(pkg,side,false,async client=>{
    firstClaim=await deliverPart(client,first)
    absent(last.path)
    absent(path)
    noProof()
  })
  await cycle(pkg,side,true,async client=>{
    assert.deepEqual(await receipt(client,first.id,'file.create_binary',side.machine),firstClaim)
    await checkHash(client,first.path,first.bytes)
    lastClaim=await deliverPart(client,last)
    partIdentities=parts.map(part=>checkFile(part.path,part.bytes))
    absent(path)
    noProof()
    client.drop('file.assemble_binary',assembly,id)
  })
  // The worker has drained the unread reply and exited before the fixture is touched again.
  const identity=checkFile(path,fixture)
  for (const [index,part] of parts.entries()) {
    assert.deepEqual(checkFile(part.path,part.bytes),partIdentities[index])
    rmSync(part.path)
  }
  noProof()

  await cycle(pkg,side,false,async client=>{
    for (const [part,claim] of [[first,firstClaim],[last,lastClaim]]) {
      absent(part.path)
      assert.deepEqual(await receipt(client,part.id,'file.create_binary',side.machine),claim)
    }
    const claim=await receipt(client,id,'file.assemble_binary',side.machine)
    await checkHash(client,path,fixture)
    assert.deepEqual(await client.run('file.assemble_binary',assembly,id),expected)
    assert.deepEqual(checkFile(path,fixture),identity)

    const edit=Buffer.from([0x00,0xff,0x80])
    writeFileSync(path,edit)
    assert.deepEqual(await client.run('file.assemble_binary',assembly,id),expected)
    assert.deepEqual(checkFile(path,edit),identity)
    rmSync(path)
    assert.deepEqual(await client.run('file.assemble_binary',assembly,id),expected)
    absent(path)
    for (const part of parts) absent(part.path)
    noProof()
    assert.deepEqual(await receipt(client,id,'file.assemble_binary',side.machine),claim)
  })
}

try {
  const pkg=packageLayout()
  const parent=fileURLToPath(new URL('../refuse/',import.meta.url))
  mkdirSync(parent,{recursive:true})
  assert(lstatSync(parent).isDirectory() && relative(parent,realpathSync.native(parent))==='')
  const work=mkdtempSync(join(parent,'transfer-'))
  try {
    await transfer(pkg,work)
    await stageParts(pkg,work)
    await assemble(pkg,work)
  }
  finally { rmSync(work,{recursive:true,force:true,maxRetries:5,retryDelay:100}) }
  console.log(JSON.stringify({stage,status:'PASS'}))
} catch { process.exitCode=1 }
