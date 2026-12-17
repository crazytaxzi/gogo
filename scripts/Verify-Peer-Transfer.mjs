// Offline proof only. The provider below never resolves a path from a peer.
// Both file names belong to the supervisor's disposable, private directory.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync,
  linkSync, unlinkSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { createInterface } from 'node:readline'

const self=fileURLToPath(import.meta.url)
const [arg,role,dir,crash]=process.argv.slice(2)
const root=arg==='--source'?resolve(dirname(self),'..'):dirname(resolve(arg))
const runtime=arg==='--source'?process.execPath:join(root,'runtime','node.exe')
const load=name=>import(pathToFileURL(join(root,'src',name+'.mjs')))
const hash=b=>createHash('sha256').update(b).digest('hex')
const bytes=Buffer.alloc(1048576+19,83), sha256=hash(bytes)
const spec={source:{machine:'East',path:'C:\\fixture.bin',size:bytes.length,sha256},
  destination:{machine:'West',path:'D:\\received.bin'},mode:'create'}
const request={ref:'remote.file.transfer',target:'West',operationId:'probe',args:spec}
async function worker(){
  assert.ok(process.send && ['East','West'].includes(role))
  const {Transfers}=await load('transfer')
  const {startLink}=await load('link')
  const {peerTransfer}=await load('peer-transfer')
  const {Catalog}=await load('catalog')
  const source=role==='East', peer=source?'West':'East'
  const a='a'.repeat(64),b='b'.repeat(64)
  const part=join(dir,'owned.part'), final=join(dir,'received.bin')
  const provider={
    claimDestination(){
      writeFileSync(part,Buffer.alloc(0),{flag:'wx'})
      return {parentIdentity:'fixture',claimKey:'fixture:RECEIVED.BIN',tempPath:part}
    },
    resume:()=>readFileSync(part),readTemp:()=>readFileSync(part),
    append(row,offset,chunk){
      assert.equal(statSync(part).size,offset)
      appendFileSync(part,chunk,{flush:true})
      if(crash==='append')process.exit(71)
    },
    commit(){
      if(crash==='intent')process.exit(72)
      if(existsSync(final)){
        if(hash(readFileSync(final))!==sha256)return {status:'uncertain'}
        if(existsSync(part))unlinkSync(part)
        return {status:'exact'}
      }
      linkSync(part,final)
      if(crash==='linked')process.exit(73)
      unlinkSync(part)
      return {status:'created'}
    },
    cleanup(){if(existsSync(part))unlinkSync(part)}
  }
  const db=new Catalog(':memory:',role,[])
  const ledger=new Transfers(join(dir,role+'.db'),role,{destination:provider,
    assertPresent:()=>({identity:'fixture',size:bytes.length,sha256})})
  let link
  const adapter=peerTransfer({machine:role,peer,localPin:source?a:b,peerPin:source?b:a,
    ledger,owner:'fixture',guarded:fn=>fn(),readSource:()=>bytes,wake:()=>link.wake()})
  const result=adapter.result
  adapter.result=f=>{
    result(f)
    if(!source && ledger.inspect(f.transferId).resultDelivered)process.send({ack:f.receiptDigest})
  }
  link=startLink({machine:role,peer,input:process.stdin,output:process.stdout,
    health:()=>({machine:role,state:'HEALTHY'}),intervalMs:100,transfer:adapter,
    snapshot:()=>db.exportChanges(),merge:()=>{},onClose:adapter.close})
  process.on('message',async m=>{
    if(m==='stop'){
      link.close();ledger.close();db.close()
      process.exit(0)
    }
    if(source && m==='start'){
      try{
        const receipt=await adapter.start(request)
        assert.equal(receipt.sha256,sha256)
        process.send({durable:receipt.receiptDigest})
      }catch(e){process.send({failure:e.code||'worker'})}
    }
  })
  process.on('disconnect',()=>process.exit(1))
  for(let i=0;i<500&&!link.status().synced;i++)await delay(10)
  assert.ok(link.status().synced)
  process.send({ready:true})
}

async function run(folder,cut=''){
  const children=[],ready=new Set(),outcomes=[]
  let ack,durable,interrupted=false,failure,started=false,chunks=0
  const exits={append:71,intent:72,linked:73}
  const start=side=>{
    const child=fork(self,[arg,side,folder,cut],{execPath:runtime,silent:true,windowsHide:true})
    children.push(child)
    child.stderr.resume()
    child.stdin.on('error',e=>{if(!interrupted)failure=e})
    child.on('error',e=>{failure=e})
    child.on('message',m=>{
      if(m.ready)ready.add(side)
      if(m.durable)durable=m.durable
      if(m.ack)ack=m.ack
      if(m.failure && !interrupted)failure=Error(m.failure)
    })
    outcomes.push(new Promise(resolve=>child.once('close',code=>{
      if(side==='West' && code===exits[cut])interrupted=true
      else if(code!==0)failure=Error('worker '+side+' exited '+code)
      resolve(code)
    })))
    return child
  }
  try{
    const east=start('East'),west=start('West')
    for(const [from,to] of [[east,west],[west,east]]){
      const reader=createInterface({input:from.stdout,crlfDelay:Infinity})
      reader.on('line',line=>{
        if(interrupted || !to.stdin.writable)return
        try{
          assert.ok(Buffer.byteLength(line)+1<=262144)
          const frame=JSON.parse(line)
          if(frame.kind==='transfer.chunk')chunks++
          if((cut==='result' && from===west || cut==='echo' && from===east) &&
            frame.kind==='transfer.result'){interrupted=true;return}
          to.stdin.write(line+'\n')
        }catch(e){failure=e}
      })
    }
    const deadline=Date.now()+9000
    while(Date.now()<deadline && !failure && !interrupted && !(ack&&durable)){
      if(!started && ready.size===2){east.send('start');started=true}
      await delay(10)
    }
    if(failure)throw failure
    if(cut)assert.ok(interrupted,cut)
    else {assert.ok(ack);assert.equal(ack,durable)}
  }finally{
    for(const child of children)if(child.connected)child.send('stop',()=>{})
    const timeout=setTimeout(()=>{for(const child of children)if(child.exitCode===null)child.kill()},1500)
    const codes=await Promise.all(outcomes)
    clearTimeout(timeout)
    assert.equal(codes[0],0)
    assert.equal(codes[1],exits[cut]??0)
  }
  return chunks
}

if(role)await worker()
else{
  if(arg!=='--source')assert.ok(statSync(arg).isFile() && statSync(runtime).isFile())
  for(const cut of ['append','intent','linked','result','echo']){
    const folder=mkdtempSync(join(tmpdir(),'twin-peer-proof-'))
    try{
      const sent=await run(folder,cut)
      const path=join(folder,'received.bin')
      const inode=existsSync(path)?statSync(path,{bigint:true}).ino:null
      const resumed=await run(folder)
      assert.equal(sent+resumed,33)
      assert.equal(hash(readFileSync(path)),sha256)
      if(inode!==null)assert.equal(statSync(path,{bigint:true}).ino,inode)
      assert.equal(statSync(path).nlink,1)
      assert.equal(existsSync(join(folder,'owned.part')),false)
    }finally{rmSync(folder,{recursive:true,force:true,maxRetries:3})}
  }
  console.log(JSON.stringify({stage:arg==='--source'?'source-peer-transfer':'packaged-peer-transfer',status:'PASS'}))
}
