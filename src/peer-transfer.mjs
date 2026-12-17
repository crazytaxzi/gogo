import { createHash } from 'node:crypto'
import { validId } from './settings.mjs'
import { transferSpecDigest, deriveTransferId, prefixSha256, chunkSha256, isTransferError } from './transfer.mjs'

function error(code){return Object.assign(new Error(code),{code})}
function requireValue(ok,code='INVALID_TRANSFER'){if(!ok)throw error(code)}

export function transferRequest(request,machine,peer) {
  requireValue(request && typeof request==='object' && Reflect.ownKeys(request).length===4 &&
    ['ref','target','operationId','args'].every(k=>Object.hasOwn(request,k)) &&
    request.ref==='remote.file.transfer' && validId(request.target) &&
    typeof request.operationId==='string' && /^[a-zA-Z0-9_-]{1,128}$/.test(request.operationId))
  const spec=request.args
  transferSpecDigest(spec)
  requireValue(spec.source.machine===machine && request.target===spec.destination.machine,'TARGET_MISMATCH')
  requireValue(peer,'PEER_UNAVAILABLE')
  requireValue(request.target===peer,'TARGET_MISMATCH')
  return spec
}

// One authenticated session. No generic request, handler or file path dispatch.
// Only the durable receiver issues results. A source can only acknowledge them.
export function peerTransfer({machine,peer,localPin,peerPin,ledger,owner,guarded,readSource,wake}){
  let pending, data, closed=false
  const controls=[]
  function enqueue(row,kind,body){
    requireValue(controls.length<8,'TRANSFER_BUSY')
    controls.push(frame(row,kind,body))
    wake()
  }
  function frame(r,kind,fields){
    const {transferId,specDigest,sourceMachine,destinationMachine}=r
    return {v:2,from:machine,to:peer,kind:'transfer.'+kind,transferId,specDigest,
      sourceMachine,destinationMachine,...fields}
  }
  function current(row){
    requireValue(row,'TRANSFER_UNKNOWN')
    requireValue(row.state!=='HELD','RECONCILIATION_REQUIRED')
    requireValue(row.localPin===localPin && row.peerPin===peerPin,'STALE_ENROLLMENT')
    return row
  }
  function known(f){
    const row=current(ledger.inspect(f.transferId))
    requireValue(row.sourceMachine===f.sourceMachine && row.destinationMachine===f.destinationMachine &&
      row.specDigest===f.specDigest,'TRANSFER_CONFLICT')
    return row
  }
  function sendResult(row){
    requireValue(row.receipt,'TRANSFER_UNCERTAIN')
    enqueue(row,'result',row.receipt)
  }
  function finish(row){
    sendResult(row)
    if(row.direction==='OUT' && pending?.id===row.transferId){
      const p=pending
      pending=data=undefined
      clearTimeout(p.timer)
      if(row.receipt.state==='completed')p.resolve(row.receipt)
      else p.reject(error(row.receipt.code))
    }
  }
  function close(){
    closed=true
    controls.length=0
    data=undefined
    if(pending){
      clearTimeout(pending.timer)
      pending.reject(error('PEER_UNAVAILABLE'))
      pending=undefined
    }
  }
  async function start(request){
    requireValue(!closed,'PEER_UNAVAILABLE')
    const spec=transferRequest(request,machine,peer)
    const {operationId}=request
    const transferId=deriveTransferId({operationId,owner,sourceMachine:machine,destinationMachine:peer,
      sourcePin:localPin,destinationPin:peerPin,specDigest:transferSpecDigest(spec)})
    requireValue(!pending,'TRANSFER_BUSY')
    const row=guarded(()=>current(ledger.claimOutgoing({transferId,operationId,owner,spec,localPin,peerPin})))
    if(row.receipt){
      sendResult(row)
      if(row.receipt.state==='completed')return row.receipt
      throw error(row.receipt.code)
    }
    enqueue(row,'offer',{operationId,owner,spec:row.spec})
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(close,60000)
      timer.unref()
      pending={id:transferId,resolve,reject,timer}
    })
  }
  function offer(f){
    const {transferId,operationId,owner,spec}=f
    requireValue(f.specDigest===transferSpecDigest(spec),'TRANSFER_CONFLICT')
    const input={transferId,operationId,owner,spec,localPin,peerPin}
    let row
    try{row=current(ledger.acceptIncoming(input))}
    catch(e){
      if(!['PROTECTED_STATE','DESTINATION_EXISTS','TRANSFER_BUSY'].includes(e.code))throw e
      row=current(ledger.refuseIncoming(input,e.code))
    }
    if(row.receipt)return sendResult(row)
    if(row.offset===row.spec.source.size)return commit(row)
    enqueue(row,'accept',{offset:row.offset,prefixSha256:row.prefixSha256})
  }
  function commit(row){
    ledger.prepareCommit(row.transferId)
    sendResult(ledger.complete(row.transferId))
  }
  function chunk(f){
    let row=known(f)
    if(row.receipt)return sendResult(row)
    try{
      row=ledger.append({...f,bytes:Buffer.from(f.data,'base64')})
      if(row.offset===row.spec.source.size)return commit(row)
      enqueue(row,'ack',{offset:row.offset,prefixSha256:row.prefixSha256})
    }catch(e){
      if(!isTransferError(e.code) || ['STALE_ENROLLMENT','RECONCILIATION_REQUIRED'].includes(e.code))throw e
      sendResult(ledger.cancel(row.transferId,e.code))
    }
  }
  function advance(f,accept){
    const row=known(f)
    if(row.receipt)return sendResult(row)
    const id=row.transferId
    requireValue(pending?.id===id,'TRANSFER_CONFLICT')
    if(row.state==='CANCEL_REQUESTED')return enqueue(row,'cancel',{offset:row.offset,code:row.cancelCode})
    try{
      const {offset,prefixSha256:prefix}=f
      if(!accept && offset===row.offset && prefix===row.prefixSha256)return
      requireValue((accept?!pending.started:pending.sent===offset) &&
        offset>=row.offset && (offset%32768===0 || offset===row.spec.source.size),'CHUNK_OUT_OF_ORDER')
      // Re-open through the identity-bound source provider on every new session.
      if(!pending.bytes){
        const raw=readSource(row)
        requireValue(Buffer.isBuffer(raw) && raw.length===row.spec.source.size,'SOURCE_CHANGED')
        pending.bytes=Buffer.from(raw)
        requireValue(createHash('sha256').update(pending.bytes).digest('hex')===row.spec.source.sha256,'SOURCE_CHANGED')
      }
      requireValue(prefixSha256(pending.bytes.subarray(0,offset))===prefix,'TRANSFER_HASH_MISMATCH')
      const next=ledger.acknowledge(id,f)
      if(accept)ledger.beginSending(id,offset,prefix)
      pending.started=true
      pending.sent=undefined
      if(offset===row.spec.source.size)return
      const bytes=pending.bytes.subarray(offset,offset+32768)
      data=frame(next,'chunk',{offset,length:bytes.length,chunkSha256:chunkSha256(id,offset,bytes),
        data:bytes.toString('base64')})
      wake()
    }catch(e){
      if(!isTransferError(e.code) || ['STALE_ENROLLMENT','RECONCILIATION_REQUIRED'].includes(e.code))throw e
      data=undefined
      const cancel=ledger.requestCancel(id,e.code)
      enqueue(cancel,'cancel',{code:e.code,offset:cancel.offset})
    }
  }
  function result(f){
    const row=known(f)
    const {state,offset,size,sha256,code,receiptDigest}=f
    const receipt={state,offset,size,sha256,code,receiptDigest}
    if(row.direction==='IN') ledger.markResultDelivered(row.transferId,receipt)
    else finish(ledger.recordResult(row.transferId,receipt))
  }
  function cancel(f){
    const row=known(f)
    requireValue(row.direction==='IN','TARGET_MISMATCH')
    sendResult(ledger.cancel(row.transferId,f.code))
  }
  function nextOutboundFrame(priority){
    if(closed)return
    const f=priority==='control'?controls.shift():data
    if(!f)return
    guarded(()=>{
      const row=known(f)
      if(f.kind==='transfer.chunk'){
        requireValue(row.state==='SENDING' && row.offset===f.offset && pending?.id===row.transferId,'TRANSFER_CONFLICT')
        pending.sent=f.offset+f.length
        data=undefined
      }
    })
    return f
  }
  const receive=fn=>f=>{requireValue(!closed,'PEER_UNAVAILABLE');guarded(()=>fn(f))}
  return {start,close,nextOutboundFrame,inspect:id=>ledger.inspect(id),offer:receive(offer),
    accept:receive(f=>advance(f,true)),ack:receive(f=>advance(f,false)),
    result:receive(result),chunk:receive(chunk),cancel:receive(cancel)}
}
