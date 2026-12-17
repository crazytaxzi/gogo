import { createHash } from 'node:crypto'
import { Catalog } from './catalog.mjs'
import { canonicalTransferSpec, isTransferError, validateTransferResult } from './transfer.mjs'

const frameLimit = 256 * 1024
const batchTarget = 32 * 1024
const snapshotLimit = 8 * 1024 * 1024
const states = new Set(['HEALTHY','SUSPECT','ALERT','RECOVERING','OPERATOR_HOLD','AWAITING_OPERATOR','BLOCKED'])
const exact = (value,keys) => value && Object.getPrototypeOf(value)===Object.prototype &&
  Reflect.ownKeys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k))
function check(ok,code='INVALID_LINK_FRAME') {
  if (!ok) throw Object.assign(new Error(code),{code})
}

// Validate the entire graph before handing it to the receiving store. Only
// that store's own allowlist can authorize a handler on the local machine.
function validate(packet,machine) {
  check(exact(packet,['version','changes','digest']) && packet.version===1 && Array.isArray(packet.changes))
  const body = JSON.stringify(packet.changes)
  check(Buffer.byteLength(body)<=snapshotLimit &&
    createHash('sha256').update(body).digest('hex')===packet.digest)
  const handlers = [...new Set(packet.changes.map(row=>row.definition.handler))]
  const verifier = new Catalog(':memory:',machine,handlers)
  try { verifier.merge(packet) }
  finally { verifier.close() }
}

function* batches(packet) {
  let changes=[], bytes=0
  for (const change of packet.changes) {
    const size=Buffer.byteLength(JSON.stringify(change))+1
    check(size<=frameLimit-512)
    if (changes.length && bytes+size>batchTarget) {
      yield {changes,last:false}
      changes=[]
      bytes=0
    }
    bytes+=size
    changes.push(change)
  }
  yield {changes,last:true}
}

// The caller owns the authenticated stream. LINK/1 remains valid without a transfer adapter.
const transferFields=new Map([
  ['offer',['operationId','owner','spec']],
  ['accept',['offset','prefixSha256']],
  ['chunk',['offset','length','chunkSha256','data']],
  ['ack',['offset','prefixSha256']],
  ['result',['state','offset','size','sha256','code','receiptDigest']],
  ['cancel',['code','offset']]
])
const hex=value=>typeof value==='string' && /^[0-9a-f]{64}$/.test(value)
const natural=value=>Number.isSafeInteger(value) && value>=0
function validateTransfer(frame,from,to,adapter) {
  check(adapter && frame.v===2 && frame.from===from && frame.to===to &&
    typeof frame.kind==='string' && frame.kind.startsWith('transfer.'))
  const name=frame.kind.slice(9)
  const fields=transferFields.get(name)
  check(fields && exact(frame,['v','from','to','kind','transferId','specDigest',
    'sourceMachine','destinationMachine',...fields]))
  const source=frame.sourceMachine===from && frame.destinationMachine===to
  const reverse=frame.sourceMachine===to && frame.destinationMachine===from
  check((source || reverse) && hex(frame.transferId) && hex(frame.specDigest))
  if(name==='offer'||name==='chunk') check(source)
  if(name==='accept'||name==='ack') check(reverse)
  if(name==='offer'){
    check(typeof frame.operationId==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(frame.operationId))
    check(typeof frame.owner==='string' && frame.owner.isWellFormed() &&
      frame.owner.length>0 && frame.owner.length<=128 && !/[\x00-\x1f\x7f]/.test(frame.owner))
    canonicalTransferSpec(frame.spec)
    check(frame.spec.source.machine===from && frame.spec.destination.machine===to)
    return name
  }
  check(natural(frame.offset))
  if(name==='ack'||name==='accept')check(hex(frame.prefixSha256))
  if(name==='cancel')check(isTransferError(frame.code))
  if(name==='chunk'){
    check(natural(frame.length) && frame.length>0 && frame.length<=32768 &&
      hex(frame.chunkSha256) && typeof frame.data==='string' && frame.data.length<=43692)
    const bytes=Buffer.from(frame.data,'base64')
    check(bytes.length===frame.length && bytes.toString('base64')===frame.data)
  }
  if(name==='result')check(hex(frame.receiptDigest))
  // The ledger lookup is read-only. Never create a receipt for an unknown ID.
  const row=adapter.inspect(frame.transferId)
  check(row && frame.offset<=row.spec.source.size,'TRANSFER_UNKNOWN')
  if(name==='result')validateTransferResult(frame,row.spec)
  return name
}

import { validPeer } from './settings.mjs'

export function startLink(options) {
  check(options && Object.getPrototypeOf(options)===Object.prototype && Reflect.ownKeys(options).every(
    key=>['machine','peer','input','output','snapshot','merge','health','intervalMs','onClose','transfer'].includes(key)),'INVALID_CONFIG')
  const {machine,peer,input,output,snapshot,merge,health,intervalMs=1000,onClose}=options
  check(validPeer(machine,peer),'INVALID_MACHINE')
  check(onClose===undefined || typeof onClose==='function','INVALID_CONFIG')
  check(input?.readable && output?.writable && [snapshot,merge,health].every(fn=>typeof fn==='function') &&
    Number.isSafeInteger(intervalMs) && intervalMs>0 && intervalMs<=2**31-1,'INVALID_CONFIG')
  const {transfer}=options
  if(transfer!==undefined)check(transfer &&
    [...transferFields.keys(),'nextOutboundFrame','inspect'].every(k=>typeof transfer[k]==='function'),'INVALID_CONFIG')
  const envelope={v:1,from:machine,to:peer}
  const buffer=Buffer.alloc(frameLimit)
  const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
  let used=0, closed=false, writing=false, immediate, timer
  let lastSeen=null, seenAt, state=null, announced=null, verified=null
  let incoming=[], received=0, outgoing, advertised, sent=null
  let pulse=true, previousHeart=false

  function connected() {
    return !closed && lastSeen!==null && performance.now()-seenAt<3*intervalMs &&
      Date.now()-Date.parse(lastSeen)<3*intervalMs
  }
  function status() {
    const live=connected()
    const synced=live && verified===announced && verified===snapshot().digest
    return {connected:live,machine:lastSeen===null?null:peer,state,lastSeen,synced}
  }
  function close() {
    if (closed) return
    closed=true
    clearInterval(timer)
    clearImmediate(immediate)
    for (const [stream,event,fn] of listeners) stream.off(event,fn)
    input.pause()
    input.unref?.()
    advertised=outgoing=null
    incoming=[]
    onClose?.()
  }

  function write(frame) {
    const json=JSON.stringify(frame.v===2?frame:{...envelope,...frame})
    check(Buffer.byteLength(json)+1<=frameLimit)
    writing=true
    output.write(json+'\n',error=>{
      if (closed || error) return // Node emits 'error' after the failed write callback.
      writing=false
      wake()
    })
  }
  // At most one outstanding write. Alternate under backpressure so a
  // heartbeat always gets the next slot without starving reconciliation.
  function wake(){
    if(!closed && !writing && !immediate)immediate=setImmediate(()=>{immediate=null;pump()})
  }
  function pump() {
    if (closed || writing) return
    try {
      if (pulse && (!previousHeart || !outgoing)) {
        const info=health()
        check(exact(info,['machine','state']) && info.machine===machine && states.has(info.state))
        if (!outgoing) {
          const packet=snapshot()
          if (packet.digest!==advertised?.digest) {
            validate(packet,machine)
            advertised=packet
          }
          if (connected() && sent!==advertised.digest) outgoing=batches(advertised)
        }
        pulse=false
        previousHeart=true
        write({kind:'heart',state:info.state,digest:advertised.digest})
      } else if (outgoing) {
        previousHeart=false
        const batch=outgoing.next().value
        if (batch.last) {
          sent=advertised.digest
          outgoing=null
        }
        write({kind:'catalog',digest:advertised.digest,...batch})
      } else if (transfer && connected() && advertised && sent===advertised.digest) {
        const control=transfer.nextOutboundFrame('control')
        const frame=control??transfer.nextOutboundFrame('data')
        if(!frame)return
        const name=validateTransfer(frame,machine,peer,transfer)
        check((name==='chunk')===(control==null))
        previousHeart=false
        write(frame)
      }
    } catch { close() }
  }

  function receive(frame) {
    if(frame?.v===2){
      check(connected())
      const name=validateTransfer(frame,peer,machine,transfer)
      transfer[name](frame)
      wake()
      return
    }
    const common=['v','from','to','kind','digest']
    check(frame?.v===1 && frame.from===peer && frame.to===machine &&
      typeof frame.digest==='string' && /^[0-9a-f]{64}$/.test(frame.digest))
    if (frame.kind==='heart') {
      check(exact(frame,[...common,'state']) && states.has(frame.state))
      check(!received || announced===frame.digest)
      announced=frame.digest
      state=frame.state
      seenAt=performance.now()
      lastSeen=new Date().toISOString()
      if(transfer && advertised && !outgoing && sent!==advertised.digest){
        outgoing=batches(advertised)
        wake()
      }
      return
    }
    check(frame.kind==='catalog' && exact(frame,[...common,'changes','last']) &&
      frame.digest===announced && Array.isArray(frame.changes) && typeof frame.last==='boolean' &&
      (frame.changes.length || (frame.last && !received)))
    received+=Buffer.byteLength(JSON.stringify(frame.changes))
    check(received<=snapshotLimit+frameLimit)
    for (const row of frame.changes) {
      check(exact(row,['revision','parents','definition','enabled','deleted']))
      incoming.push(row)
    }
    if (frame.last) {
      const packet={version:1,changes:incoming,digest:announced}
      validate(packet,machine)
      merge(packet)
      verified=announced
      incoming=[]
      received=0
    }
  }

  function read(chunk) {
    try {
      check(Buffer.isBuffer(chunk))
      let pos=0
      while (!closed && pos<chunk.length) {
        const newline=chunk.indexOf(10,pos)
        const end=newline===-1?chunk.length:newline
        check(used+end-pos<frameLimit)
        used+=chunk.copy(buffer,used,pos,end)
        if (newline===-1) break
        const json=decoder.decode(buffer.subarray(0,used))
        const frame=JSON.parse(json)
        check(JSON.stringify(frame)===json) // reject duplicate keys and ambiguous encodings
        used=0
        receive(frame)
        pos=newline+1
      }
    } catch { close() }
  }

  const listeners=[
    [input,'error',close],[input,'end',close],[input,'close',close],
    [output,'error',close],[output,'finish',close],[output,'close',close],
    [input,'data',read]
  ]
  timer=setInterval(()=>{pulse=true; pump()},intervalMs)
  timer.unref()
  for (const [stream,event,fn] of listeners) stream.on(event,fn)
  pump()
  return {status,close,wake}
}
