import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { Catalog } from '../src/catalog.mjs'
import { Transfers } from '../src/transfer.mjs'
import { startLink } from '../src/link.mjs'
import { peerTransfer, transferRequest } from '../src/peer-transfer.mjs'

const data=Buffer.alloc(1048576+37,17)
const sha256=createHash('sha256').update(data).digest('hex')
const spec={source:{machine:'East',path:'C:\\source.bin',size:data.length,sha256},
  destination:{machine:'West',path:'D:\\copy.bin'},mode:'create'}
const request={ref:'remote.file.transfer',target:'West',operationId:'copy-1',args:spec}
const pinA='a'.repeat(64),pinB='b'.repeat(64)
function pair(t,readSource=()=>data,admit=()=>{}){
  let contents=Buffer.alloc(0),commits=0,appends=0
  const source=new Transfers(':memory:','East',{assertPresent:()=>({size:data.length,sha256,identity:42})})
  const dest=new Transfers(':memory:','West',{destination:{
    claimDestination(){admit();return {claimKey:'v:1:COPY.BIN',tempPath:'isolated',parentIdentity:'v:1'}},
    resume(){return contents},readTemp(){return contents},
    append(row,offset,b){assert.equal(offset,contents.length);appends++;contents=Buffer.concat([contents,b])},
    cleanup(){contents=Buffer.alloc(0)},
    commit(){commits++;return {status:'created'}}
  }})
  t.after(()=>{source.close();dest.close()})
  async function open(drop=()=>false){
    const ab=new PassThrough(),ba=new PassThrough(),frames=[]
    const links=[]
    function close(){for(const x of links)x.close()}
    function side(machine,peer,localPin,peerPin,ledger,input,output){
      const db=new Catalog(':memory:',machine,[])
      let link
      const transfer=peerTransfer({machine,peer,localPin,peerPin,ledger,owner:'local-owner',
        guarded:fn=>fn(),readSource,wake:()=>link.wake()})
      const send=output.write.bind(output)
      output.write=(s,cb)=>{
        const frame=JSON.parse(s)
        frames.push(frame)
        if(drop(frame)) {queueMicrotask(close);cb();return true}
        return send(s,cb)
      }
      link=startLink({machine,peer,transfer,input,output,intervalMs:150,
        snapshot:()=>db.exportChanges(),merge:()=>{},health:()=>({machine,state:'HEALTHY'}),
        onClose:()=>transfer.close()})
      t.after(()=>{link.close();db.close()})
      links.push(link)
      return transfer
    }
    const left=side('East','West',pinA,pinB,source,ba,ab)
    const right=side('West','East',pinB,pinA,dest,ab,ba)
    for(let i=0;i<100&&!links.every(l=>l.status().synced);i++) await sleep(5)
    assert.ok(links.every(l=>l.status().synced))
    return {left,right,frames,close}
  }
  return {open,source,dest,get contents(){return contents},get appends(){return appends},get commits(){return commits}}
}

test('closed public ingress derives roles and rejects extra owner and wrong targets',()=>{
  assert.equal(transferRequest(request,'East','West'),spec)
  assert.throws(()=>transferRequest({...request,owner:'outside'},'East','West'),{code:'INVALID_TRANSFER'})
  assert.throws(()=>transferRequest({...request,target:'North'},'East','West'),{code:'TARGET_MISMATCH'})
  assert.throws(()=>transferRequest({...request,args:{...spec,mode:'replace'}},'East','West'),{code:'INVALID_TRANSFER'})
})
test('changed source requests cancellation and waits for the durable receiver result',{timeout:3000},async t=>{
  const f=pair(t,()=>Buffer.alloc(data.length))
  const a=await f.open()
  await assert.rejects(a.left.start(request),{code:'SOURCE_CHANGED'})
  const cancel=a.frames.find(x=>x.kind==='transfer.cancel')
  assert.ok(cancel)
  assert.equal(f.source.inspect(cancel.transferId).receipt.code,'SOURCE_CHANGED')
  assert.equal(f.appends,0)
  assert.equal(f.commits,0)
})
test('bad chunk digest cannot reach the destination provider',{timeout:3000},async t=>{
  const f=pair(t)
  const a=await f.open()
  const original=a.right.chunk
  a.right.chunk=frame=>original({...frame,chunkSha256:'0'.repeat(64)})
  await assert.rejects(a.left.start(request),{code:'CHUNK_HASH_MISMATCH'})
  assert.equal(f.appends,0)
  assert.equal(f.commits,0)
})
for(const reason of ['PROTECTED_STATE','DESTINATION_EXISTS','TRANSFER_BUSY']){
  test('receiver refusal preserves the link and both peers replay '+reason,{timeout:5000},async t=>{
    let calls=0
    const f=pair(t,()=>data,()=>{
      if(++calls===1)throw Object.assign(new Error(reason),{code:reason})
    })
    const a=await f.open()
    await assert.rejects(a.left.start(request),{code:reason})
    const id=a.frames.find(frame=>frame.kind==='transfer.offer').transferId
    const refused=f.dest.inspect(id)
    assert.equal(refused.receipt.state,'failed')
    assert.equal(refused.receipt.code,reason)
    assert.equal(refused.claimKey,null)
    assert.equal(refused.tempPath,null)
    assert.deepEqual(f.source.inspect(id).receipt,refused.receipt)
    await assert.rejects(a.left.start(request),{code:reason})
    assert.equal(calls,1)
    assert.equal(f.appends,0)
    assert.equal(f.commits,0)
    const next=await a.left.start({...request,operationId:'retry-after-refusal'})
    assert.equal(next.state,'completed')
    assert.equal(f.dest.inspect(id).resultDelivered,true)
    assert.equal(calls,2)
    assert.equal(f.commits,1)
  })
}
for(const cut of ['none','transfer.ack','transfer.result','result-ack']){
  test('authenticated adapter roundtrip with interruption at '+cut,{timeout:8000},async t=>{
    const f=pair(t)
    let first=true
    const a=await f.open(frame=>{
      if(cut==='result-ack'?frame.kind==='transfer.result' && frame.from==='East':frame.kind===cut){
        if(first){first=false;return true}
      }
      return false
    })
    const run=a.left.start(request)
    if(cut==='transfer.ack'||cut==='transfer.result')await assert.rejects(run,{code:'PEER_UNAVAILABLE'})
    else assert.equal((await run).state,'completed')
    await sleep(20)
    a.close()
    const b=await f.open()
    const result=await b.left.start(request)
    assert.equal(result.state,'completed')
    assert.deepEqual(f.contents,data)
    assert.equal(f.commits,1)
    assert.equal(f.appends,33)
    await sleep(20)
    const frames=[...a.frames,...b.frames].filter(x=>x.kind==='transfer.result')
    assert.ok(frames.some(x=>x.from==='East')&&frames.some(x=>x.from==='West'))
    assert.ok(frames.every(x=>x.receiptDigest===result.receiptDigest))
    assert.equal(f.dest.inspect(frames[0].transferId).resultDelivered,true)
    assert.equal(f.source.inspect(frames[0].transferId).receipt.state,'completed')
    if(cut==='transfer.ack')assert.equal(b.frames.find(x=>x.kind==='transfer.chunk').offset,32768)
  })
}
