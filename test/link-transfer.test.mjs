import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough, Writable } from 'node:stream'
import { setImmediate as turn } from 'node:timers/promises'
import { Catalog } from '../src/catalog.mjs'
import { startLink } from '../src/link.mjs'
import { chunkSha256, prefixSha256, transferSpecDigest } from '../src/transfer.mjs'

const machine='Atlas', peer='Borealis', id='a'.repeat(64)
const spec={source:{machine:peer,path:'C:\\input.bin',size:1048576,sha256:'b'.repeat(64)},
  destination:{machine,path:'D:\\out.bin'},mode:'create'}
const common={v:2,from:peer,to:machine,sourceMachine:peer,destinationMachine:machine,
  transferId:id,specDigest:transferSpecDigest(spec)}
const offer={...common,kind:'transfer.offer',spec,operationId:'job1',owner:'local'}
const bytes=Buffer.alloc(32768,9)
const chunk={...common,kind:'transfer.chunk',offset:0,length:bytes.length,
  data:bytes.toString('base64'),chunkSha256:chunkSha256(id,0,bytes)}
function fixture(t,{slow=false,known=true}={}) {
  const db=new Catalog(':memory:',machine,[])
  const input=new PassThrough(), sent=[], calls=[], pending=[], control=[], data=[]
  const output=new Writable({write(b,enc,done){
    sent.push(JSON.parse(b))
    if(slow) pending.push(done)
    else done()
  }})
  const transfer={inspect:key=>known&&key===id?{spec}:null,
    nextOutboundFrame:priority=>(priority==='control'?control:data).shift()}
  for(const name of ['offer','accept','chunk','ack','cancel','result'])
    transfer[name]=frame=>calls.push(frame.kind)
  let closed=0
  const link=startLink({machine,peer,input,output,transfer,intervalMs:1000,
    snapshot:()=>db.exportChanges(),health:()=>({machine,state:'HEALTHY'}),merge:()=>{},
    onClose:()=>closed++})
  t.after(()=>{link.close();db.close();input.destroy();output.destroy()})
  function write(x){input.write(JSON.stringify(x)+'\n')}
  write({v:1,from:peer,to:machine,kind:'heart',digest:db.exportChanges().digest,state:'HEALTHY'})
  return {write,input,calls,closed:()=>closed,sent,pending,control,data,link}
}
test('LINK/2 admits only fixed messages on a live link and leaves bytes opaque',async t=>{
  const f=fixture(t)
  await turn()
  f.write(offer)
  f.write(chunk)
  f.write({...common,kind:'transfer.cancel',offset:0,code:'TRANSFER_CANCELED'})
  assert.equal(f.closed(),0)
  assert.deepEqual(f.calls,['transfer.offer','transfer.chunk','transfer.cancel'])
})
test('unknown ID, extra dispatch fields, direction errors and invalid byte encodings close silently',async t=>{
  for(const bad of [{...offer,method:'run'}, {...offer,owner:7}, {...offer,from:machine},
    {...chunk,data:chunk.data+'\n'}, {...chunk,length:1}, {...chunk,offset:-1},
    {...chunk,transferId:'e'.repeat(64)}, {...common,kind:'transfer.ack',offset:0,
      prefixSha256:prefixSha256(Buffer.alloc(0))},
    {...common,kind:'transfer.result',state:'completed',size:null,sha256:null,offset:0,
      code:null,receiptDigest:'a'.repeat(64)}, {...chunk,kind:'transfer.run'}]){
    const f=fixture(t)
    await turn()
    f.write(bad)
    assert.equal(f.closed(),1,bad.kind)
    assert.deepEqual(f.calls,[])
    assert.ok(!f.sent.some(x=>x.v===2))
  }
})
test('backpressure holds one write and ranks catalog and control ahead of bulk bytes',async t=>{
  const f=fixture(t,{slow:true})
  await turn()
  f.data.push({...chunk,from:machine,to:peer,sourceMachine:machine,destinationMachine:peer})
  f.control.push({...common,from:machine,to:peer,kind:'transfer.accept',offset:0,
    prefixSha256:prefixSha256(Buffer.alloc(0))})
  f.link.wake()
  assert.deepEqual(f.sent.map(x=>x.kind),['heart'])
  for(const kind of ['catalog','transfer.accept','transfer.chunk']){
    assert.equal(f.pending.length,1)
    f.pending.shift()()
    await turn()
    assert.equal(f.sent.at(-1).kind,kind)
  }
  assert.equal(f.closed(),0)
})
