
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { validId } from './settings.mjs';

const MiB=1024*1024, CHUNK=32768, HEX=/^[0-9a-f]{64}$/;
const ACTIVE=['OFFERED','ACCEPTED','SENDING','RECEIVING','COMMITTING','CANCEL_REQUESTED'];
const TERMINAL=['COMPLETED','CANCELED','UNCERTAIN','HELD'];
const ERRORS=new Set(['PEER_UNAVAILABLE','PEER_MISMATCH','TARGET_MISMATCH','INVALID_TRANSFER',
'TRANSFER_TOO_LARGE','TRANSFER_CONFLICT','TRANSFER_BUSY','TRANSFER_UNKNOWN','SOURCE_NOT_FOUND',
'SOURCE_CHANGED','DESTINATION_EXISTS','PROTECTED_STATE','CHUNK_OUT_OF_ORDER','CHUNK_HASH_MISMATCH',
'TRANSFER_HASH_MISMATCH','TRANSFER_UNCERTAIN','TRANSFER_CANCELED','STALE_ENROLLMENT','RECONCILIATION_REQUIRED']);

export const isTransferError=code=>ERRORS.has(code)&&code!=='TRANSFER_UNKNOWN'
export function validateTransferResult(r,spec){
  check(Number.isSafeInteger(r.offset)&&r.offset>=0&&r.offset<=spec.source.size)
  if(r.state==='completed'){
    check(r.offset===spec.source.size&&r.size===r.offset&&r.sha256===spec.source.sha256&&r.code===null)
    return
  }
  check(r.size===null&&r.sha256===null)
  const codes=new Map([['canceled','TRANSFER_CANCELED'],['uncertain','TRANSFER_UNCERTAIN'],
    ['held','RECONCILIATION_REQUIRED']])
  if(r.state==='failed')check(isTransferError(r.code)&&![...codes.values()].includes(r.code))
  else check(codes.has(r.state)&&codes.get(r.state)===r.code)
}

function fail(code,cause){return Object.assign(new Error(code,{cause}),{code})}
function check(ok,code='INVALID_TRANSFER'){if(!ok)throw fail(code)}
function plain(v){if(!v||typeof v!=='object'||Array.isArray(v))return false;const p=Object.getPrototypeOf(v);return p===Object.prototype||p===null}
function exact(v,keys){return plain(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k))}
function string(v){return typeof v==='string'&&v.isWellFormed()}
function s(v){check(string(v));const b=Buffer.from(v);return Buffer.concat([Buffer.from('s'+b.length+':'),b])}
function u(v){check(Number.isSafeInteger(v)&&v>=0);return Buffer.from('u'+v+';')}
function c(domain,fields){return Buffer.concat([Buffer.from(domain),Buffer.from([0]),...fields.map(v=>v===null?Buffer.from('n;'):typeof v==='string'?s(v):u(v))])}
function sha(...parts){const h=createHash('sha256');for(const p of parts)h.update(p);return h.digest('hex')}
function op(v){return typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v)}
function owner(v){return string(v)&&v.length>0&&v.length<=128&&!/[\x00-\x1f\x7f]/.test(v)}
function pin(v){return typeof v==='string'&&HEX.test(v)}
function tid(v){return typeof v==='string'&&HEX.test(v)}
function freeze(v){if(v&&typeof v==='object'&&!Object.isFrozen(v)){for(const x of Object.values(v))freeze(x);Object.freeze(v)}return v}
function now(){return new Date().toISOString()}

export function validateWindowsTransferPath(path){
  check(string(path)&&path.length>=4&&path.length<=4096&&/^[A-Za-z]:\\/.test(path));
  check(!path.includes('/')&&!/^\\\\[?.]\\/.test(path)&&path.indexOf(':',2)===-1);
  const parts=path.slice(3).split('\\');
  check(parts.length&&parts.every(x=>x.length));
  for(const part of parts){
    check(part!=='.'&&part!=='..'&&!/[\x00-\x1f<>:"|?*]/.test(part)&&!/[ .]$/.test(part));
    check(!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
  }
  return path
}
function validSpec(spec){
  check(exact(spec,['source','destination','mode'])&&exact(spec.source,['machine','path','size','sha256'])&&exact(spec.destination,['machine','path']));
  check(validId(spec.source.machine)&&validId(spec.destination.machine)&&spec.source.machine.toLowerCase()!==spec.destination.machine.toLowerCase());
  validateWindowsTransferPath(spec.source.path);validateWindowsTransferPath(spec.destination.path);
  check(Number.isSafeInteger(spec.source.size));
  check(spec.source.size>=MiB&&spec.source.size<=16*MiB,'TRANSFER_TOO_LARGE');
  check(pin(spec.source.sha256)&&spec.mode==='create');return spec
}
export function canonicalTransferSpec(spec){
  validSpec(spec);return c('SENTIONCE-LINK2-SPEC/1',[spec.source.machine,spec.source.path,spec.source.size,spec.source.sha256,spec.destination.machine,spec.destination.path,spec.mode])
}
export function transferSpecDigest(spec){return sha(canonicalTransferSpec(spec))}
function validClaim(x){
  check(exact(x,['operationId','owner','sourceMachine','destinationMachine','sourcePin','destinationPin','specDigest']));
  check(op(x.operationId)&&owner(x.owner)&&validId(x.sourceMachine)&&validId(x.destinationMachine)&&pin(x.sourcePin)&&pin(x.destinationPin)&&pin(x.specDigest));return x
}
export function deriveTransferId(x){
  validClaim(x);return sha(c('SENTIONCE-LINK2-ID/1',[x.operationId,x.owner,x.sourceMachine,x.destinationMachine,x.sourcePin,x.destinationPin,x.specDigest]))
}
export function chunkSha256(id,offset,bytes){
  check(tid(id)&&Number.isSafeInteger(offset)&&offset>=0&&(Buffer.isBuffer(bytes)||ArrayBuffer.isView(bytes)));
  const b=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);return sha(c('SENTIONCE-LINK2-CHUNK/1',[id,offset,b.length]),b)
}
export function prefixSha256(bytes){
  check(Buffer.isBuffer(bytes)||ArrayBuffer.isView(bytes));const b=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  return sha(Buffer.from('SENTIONCE-LINK2-PREFIX/1'),Buffer.from([0]),b)
}
export function receiptDigest(r){
  check(exact(r,['transferId','operationId','owner','sourceMachine','destinationMachine','sourcePin','destinationPin','specDigest','state','offset','size','sha256','code']));
  check(tid(r.transferId)&&op(r.operationId)&&owner(r.owner)&&validId(r.sourceMachine)&&validId(r.destinationMachine)&&pin(r.sourcePin)&&pin(r.destinationPin)&&pin(r.specDigest));
  check(['completed','canceled','failed','uncertain','held'].includes(r.state)&&Number.isSafeInteger(r.offset)&&r.offset>=0);
  check(r.size===null||Number.isSafeInteger(r.size));check(r.sha256===null||pin(r.sha256));check(r.code===null||ERRORS.has(r.code));
  return sha(c('SENTIONCE-LINK2-RECEIPT/1',[r.transferId,r.operationId,r.owner,r.sourceMachine,r.destinationMachine,r.sourcePin,r.destinationPin,r.specDigest,r.state,r.offset,r.size,r.sha256,r.code]))
}
function leaf(path){return path.slice(path.lastIndexOf('\\')+1).normalize('NFC').toUpperCase()}
function same(a,b){
  if(a===b)return true
  if(!plain(a)||!plain(b))return false
  return exact(a,Object.keys(b))&&Object.keys(b).every(k=>same(a[k],b[k]))
}
function unsupported(){throw fail('PROTECTED_STATE')}

export class Transfers{
  #db;#machine;#protected;#present;#witness;#dest;
  constructor(file,machine,{protectedPath=()=>false,assertPresent=()=>{throw fail('SOURCE_NOT_FOUND')},witness=()=>true,destination=null}={}){
    check(typeof file==='string'&&file&&!file.includes('\0'));check(validId(machine),'INVALID_MACHINE');
    check(typeof protectedPath==='function'&&typeof assertPresent==='function'&&typeof witness==='function');
    this.#machine=machine;this.#protected=protectedPath;this.#present=assertPresent;this.#witness=witness;
    this.#dest=destination||{claimDestination:unsupported,resume:unsupported,append:unsupported,readTemp:unsupported,commit:unsupported,cleanup:unsupported,destinationAbsent:unsupported};
    try{
      this.#db=new DatabaseSync(file,{timeout:5000});
      const mode=this.#db.prepare('PRAGMA journal_mode = WAL').get().journal_mode;
      check(file===':memory:'||mode==='wal','LEDGER_UNAVAILABLE');
      this.#db.exec(`PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS transfer_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),machine TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS transfers(
 transfer_id TEXT PRIMARY KEY,operation_id TEXT NOT NULL,owner TEXT NOT NULL,
 direction TEXT NOT NULL CHECK(direction IN ('IN','OUT')),source_machine TEXT NOT NULL,destination_machine TEXT NOT NULL,
 local_pin TEXT NOT NULL,peer_pin TEXT NOT NULL,source_pin TEXT NOT NULL,destination_pin TEXT NOT NULL,
 spec_digest TEXT NOT NULL,spec_json TEXT NOT NULL,state TEXT NOT NULL,offset INTEGER NOT NULL,prefix_sha256 TEXT NOT NULL,
 source_identity TEXT,claim_key TEXT,temp_path TEXT,receipt_json TEXT,result_delivered INTEGER NOT NULL DEFAULT 0 CHECK(result_delivered IN (0,1)),
 created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 CHECK(state IN ('OFFERED','ACCEPTED','SENDING','RECEIVING','COMMITTING','CANCEL_REQUESTED','COMPLETED','CANCELED','UNCERTAIN','HELD'))
) STRICT;
CREATE TABLE IF NOT EXISTS transfer_cancellations(
 transfer_id TEXT PRIMARY KEY REFERENCES transfers(transfer_id),code TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS transfer_direction_slot ON transfers(direction)
  WHERE state IN ('OFFERED','ACCEPTED','SENDING','RECEIVING','COMMITTING','CANCEL_REQUESTED');
CREATE UNIQUE INDEX IF NOT EXISTS transfer_operation_mapping ON transfers(owner,source_machine,source_pin,operation_id);
CREATE UNIQUE INDEX IF NOT EXISTS transfer_destination_claim ON transfers(claim_key) WHERE claim_key IS NOT NULL;`);
      this.#db.prepare('INSERT INTO transfer_identity VALUES(1,?) ON CONFLICT DO NOTHING').run(machine);
      check(this.#db.prepare('SELECT machine FROM transfer_identity WHERE singleton=1').get().machine===machine,'TARGET_MISMATCH')
    }catch(e){this.close();if(e.code==='TARGET_MISMATCH'||e.code==='INVALID_MACHINE')throw e;throw fail('LEDGER_UNAVAILABLE',e)}
  }
  close(){if(this.#db?.isOpen)this.#db.close()}
  #tx(fn){this.#db.exec('BEGIN IMMEDIATE');try{const v=fn();this.#db.exec('COMMIT');return v}catch(e){try{this.#db.exec('ROLLBACK')}catch{}throw e}}
  #decode(r){
    if(!r)return null;
    return freeze({transferId:r.transfer_id,operationId:r.operation_id,owner:r.owner,direction:r.direction,sourceMachine:r.source_machine,destinationMachine:r.destination_machine,
      localPin:r.local_pin,peerPin:r.peer_pin,sourcePin:r.source_pin,destinationPin:r.destination_pin,specDigest:r.spec_digest,spec:JSON.parse(r.spec_json),state:r.state,
      cancelCode:r.state==='CANCEL_REQUESTED'?this.#db.prepare('SELECT code FROM transfer_cancellations WHERE transfer_id=?').get(r.transfer_id)?.code:null,
      offset:r.offset,prefixSha256:r.prefix_sha256,sourceIdentity:r.source_identity===null?null:JSON.parse(r.source_identity),claimKey:r.claim_key,tempPath:r.temp_path,
      receipt:r.receipt_json===null?null:JSON.parse(r.receipt_json),resultDelivered:r.result_delivered===1,createdAt:r.created_at,updatedAt:r.updated_at})
  }
  #raw(id){check(tid(id));return this.#db.prepare('SELECT * FROM transfers WHERE transfer_id=?').get(id)}
  inspect(id){return this.#decode(this.#raw(id))}
  #known(id){const r=this.inspect(id);check(r,'TRANSFER_UNKNOWN');if(r.state==='HELD')throw fail('RECONCILIATION_REQUIRED');return r}
  #guard(r,event){check(this.#witness(r,event)!==false,'STALE_ENROLLMENT')}
  #source(r){
    let x;try{x=this.#present(r.spec.source,r.sourceIdentity)}catch(e){if(e.code==='SOURCE_NOT_FOUND'||e.code==='SOURCE_CHANGED')throw e;throw fail('SOURCE_CHANGED',e)}
    check(plain(x)&&x.size===r.spec.source.size&&x.sha256===r.spec.source.sha256,'SOURCE_CHANGED');
    if(r.sourceIdentity!==null)check(same(x,r.sourceIdentity),'SOURCE_CHANGED');return x
  }
  #input(input,direction){
    check(exact(input,['transferId','operationId','owner','localPin','peerPin','spec']));validSpec(input.spec);
    check(tid(input.transferId)&&op(input.operationId)&&owner(input.owner)&&pin(input.localPin)&&pin(input.peerPin));
    const sourcePin=direction==='OUT'?input.localPin:input.peerPin,destinationPin=direction==='OUT'?input.peerPin:input.localPin;
    const req={...input,direction,sourcePin,destinationPin,sourceMachine:input.spec.source.machine,destinationMachine:input.spec.destination.machine,specDigest:transferSpecDigest(input.spec)};
    check(input.transferId===deriveTransferId({operationId:req.operationId,owner:req.owner,sourceMachine:req.sourceMachine,destinationMachine:req.destinationMachine,sourcePin,destinationPin,specDigest:req.specDigest}),'TRANSFER_CONFLICT');
    check((direction==='OUT'?req.sourceMachine:req.destinationMachine)===this.#machine,'TARGET_MISMATCH');
    return req
  }
  #checkPaths(q){
    check(!this.#protected(q.spec.source.path)&&!this.#protected(q.spec.destination.path),'PROTECTED_STATE')
  }
  #same(r,q){return ['transferId','operationId','owner','direction','sourceMachine','destinationMachine','localPin','peerPin','sourcePin','destinationPin','specDigest'].every(k=>r[k]===q[k])&&same(r.spec,q.spec)}
  #existing(q){
    const r=this.inspect(q.transferId);
    if(r){if(r.state==='HELD')throw fail('RECONCILIATION_REQUIRED');check(this.#same(r,q),'TRANSFER_CONFLICT');return r}
    const m=this.#db.prepare('SELECT transfer_id FROM transfers WHERE owner=? AND source_machine=? AND source_pin=? AND operation_id=?').get(q.owner,q.sourceMachine,q.sourcePin,q.operationId);
    check(!m||m.transfer_id===q.transferId,'TRANSFER_CONFLICT');return null
  }
  #slot(direction){return this.#db.prepare("SELECT transfer_id FROM transfers WHERE direction=? AND state IN ('OFFERED','ACCEPTED','SENDING','RECEIVING','COMMITTING','CANCEL_REQUESTED') LIMIT 1").get(direction)}
  #insert(q,{sourceIdentity=null,claimKey=null,tempPath=null,refusal=null}={}){
    const at=now();
    try{this.#db.prepare(`INSERT INTO transfers(transfer_id,operation_id,owner,direction,source_machine,destination_machine,local_pin,peer_pin,source_pin,destination_pin,spec_digest,spec_json,state,offset,prefix_sha256,source_identity,claim_key,temp_path,receipt_json,result_delivered,created_at,updated_at)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`).run(q.transferId,q.operationId,q.owner,q.direction,q.sourceMachine,q.destinationMachine,q.localPin,q.peerPin,q.sourcePin,q.destinationPin,q.specDigest,JSON.stringify(q.spec),refusal?'CANCELED':'OFFERED',0,prefixSha256(Buffer.alloc(0)),sourceIdentity===null?null:JSON.stringify(sourceIdentity),claimKey,tempPath,refusal?JSON.stringify(refusal):null,at,at)}
    catch(e){if(/UNIQUE constraint failed/i.test(String(e.message)))throw fail('TRANSFER_BUSY',e);throw e}
    return this.inspect(q.transferId)
  }
  claimOutgoing(input){
    const held=plain(input)&&tid(input.transferId)?this.inspect(input.transferId):null;if(held?.state==='HELD')throw fail('RECONCILIATION_REQUIRED');
    const q=this.#input(input,'OUT'),old=this.#existing(q)
    if(old?.receipt)return old
    this.#checkPaths(q)
    if(old)return old
    let x;try{x=this.#present(q.spec.source,null)}catch(e){if(e.code==='SOURCE_NOT_FOUND'||e.code==='SOURCE_CHANGED')throw e;if(e.code==='PROTECTED_STATE')throw e;throw fail('SOURCE_NOT_FOUND',e)}
    check(plain(x)&&x.size===q.spec.source.size&&x.sha256===q.spec.source.sha256,'SOURCE_CHANGED');check(!this.#slot('OUT'),'TRANSFER_BUSY');this.#guard(q,'claim-outgoing');
    return this.#tx(()=>this.#insert(q,{sourceIdentity:x}))
  }
  // A valid, authenticated offer may fail before any destination is reserved.
  // Store its final receipt in one insert, without taking a live data slot.
  refuseIncoming(input,code){
    check(['PROTECTED_STATE','DESTINATION_EXISTS','TRANSFER_BUSY'].includes(code))
    const q=this.#input(input,'IN')
    this.#guard(q,'refuse-incoming')
    return this.#tx(()=>{
      const old=this.#existing(q)
      if(old){check(old.receipt,'TRANSFER_CONFLICT');return old}
      const refusal=this.#receipt({...q,offset:0},'failed',code)
      return this.#insert(q,{refusal})
    })
  }
  acceptIncoming(input){
    const held=plain(input)&&tid(input.transferId)?this.inspect(input.transferId):null;if(held?.state==='HELD')throw fail('RECONCILIATION_REQUIRED');
    const q=this.#input(input,'IN'),old=this.#existing(q)
    if(old?.receipt)return old
    this.#checkPaths(q)
    if(old)return this.resume(q.transferId)
    check(!this.#slot('IN'),'TRANSFER_BUSY');let d;
    try{d=this.#dest.claimDestination(q.spec.destination,q.transferId,leaf(q.spec.destination.path))}catch(e){if(['DESTINATION_EXISTS','PROTECTED_STATE','TRANSFER_BUSY'].includes(e.code))throw e;throw fail('PROTECTED_STATE',e)}
    check(exact(d,['claimKey','tempPath','parentIdentity'])&&typeof d.claimKey==='string'&&d.claimKey&&typeof d.tempPath==='string'&&d.tempPath,'PROTECTED_STATE');
    this.#guard({...q,claimKey:d.claimKey},'claim-incoming');let r;
    try{r=this.#tx(()=>this.#insert(q,{claimKey:d.claimKey,tempPath:d.tempPath}))}catch(e){try{this.#dest.cleanup({...q,tempPath:d.tempPath})}catch{}throw e}
    return this.resume(r.transferId)
  }
  resume(id){
    const r=this.#known(id);if(TERMINAL.includes(r.state))return r;this.#guard(r,'resume');
    // A replay cannot reopen the cancellation window after durable commit intent.
    if(r.state==='COMMITTING')return this.complete(id)
    if(r.state==='CANCEL_REQUESTED')return r.direction==='OUT'?r:this.cancel(id,r.cancelCode)
    if(r.direction==='OUT'){this.#source(r);return r}
    let b;try{b=this.#dest.resume(r)}catch(e){throw fail('TRANSFER_UNCERTAIN',e)}
    check(Buffer.isBuffer(b)||ArrayBuffer.isView(b),'TRANSFER_UNCERTAIN');b=Buffer.from(b.buffer,b.byteOffset,b.byteLength);check(b.length<=r.spec.source.size,'TRANSFER_UNCERTAIN')
    // At most one flushed chunk can be ahead of the durable acknowledgement.
    const next=Math.min(r.offset+CHUNK,r.spec.source.size)
    check((b.length===r.offset||b.length===next) &&
      prefixSha256(b.subarray(0,r.offset))===r.prefixSha256,'TRANSFER_UNCERTAIN')
    return this.#tx(()=>{this.#db.prepare('UPDATE transfers SET state=?,offset=?,prefix_sha256=?,updated_at=? WHERE transfer_id=?').run(b.length?'RECEIVING':'ACCEPTED',b.length,prefixSha256(b),now(),id);return this.inspect(id)})
  }
  beginSending(id,offset,prefix){
    const r=this.#known(id);check(r.direction==='OUT'&&['OFFERED','SENDING'].includes(r.state));this.#guard(r,'send');this.#source(r);check(offset===r.offset&&prefix===r.prefixSha256,'CHUNK_OUT_OF_ORDER');
    return this.#tx(()=>{this.#db.prepare("UPDATE transfers SET state='SENDING',updated_at=? WHERE transfer_id=?").run(now(),id);return this.inspect(id)})
  }
  acknowledge(id,{offset,prefixSha256:prefix}){
    const r=this.#known(id);check(r.direction==='OUT'&&['OFFERED','SENDING'].includes(r.state));if(offset===r.offset&&prefix===r.prefixSha256)return r;
    check(Number.isSafeInteger(offset)&&offset>r.offset&&offset<=r.spec.source.size&&pin(prefix),'CHUNK_OUT_OF_ORDER');this.#guard(r,'acknowledge');this.#source(r);
    return this.#tx(()=>{this.#db.prepare("UPDATE transfers SET state='SENDING',offset=?,prefix_sha256=?,updated_at=? WHERE transfer_id=?").run(offset,prefix,now(),id);return this.inspect(id)})
  }
  append({transferId:id,offset,bytes,chunkSha256:digest}){
    const r=this.#known(id);check(r.direction==='IN');check(r.state==='ACCEPTED'||r.state==='RECEIVING',r.receipt?.code||'TRANSFER_CANCELED');
    check(Number.isSafeInteger(offset)&&offset===r.offset,'CHUNK_OUT_OF_ORDER');check(Buffer.isBuffer(bytes)||ArrayBuffer.isView(bytes));
    const b=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength),expected=Math.min(CHUNK,r.spec.source.size-offset);
    check(expected>0&&b.length===expected,'CHUNK_OUT_OF_ORDER');check(digest===chunkSha256(id,offset,b),'CHUNK_HASH_MISMATCH');this.#guard(r,'append');
    try{this.#dest.append(r,offset,b)}catch(e){throw fail('TRANSFER_UNCERTAIN',e)}
    let all;try{all=this.#dest.readTemp(r)}catch(e){throw fail('TRANSFER_UNCERTAIN',e)}
    all=Buffer.from(all.buffer,all.byteOffset,all.byteLength);check(all.length===offset+b.length,'TRANSFER_UNCERTAIN');
    return this.#tx(()=>{this.#db.prepare("UPDATE transfers SET state='RECEIVING',offset=?,prefix_sha256=?,updated_at=? WHERE transfer_id=?").run(all.length,prefixSha256(all),now(),id);return this.inspect(id)})
  }
  prepareCommit(id){
    const r=this.#known(id);if(r.state==='COMMITTING')return r;check(r.direction==='IN'&&r.state==='RECEIVING');check(r.offset===r.spec.source.size,'CHUNK_OUT_OF_ORDER');this.#guard(r,'commit-intent');
    let b;try{b=this.#dest.readTemp(r)}catch(e){throw fail('TRANSFER_UNCERTAIN',e)}b=Buffer.from(b.buffer,b.byteOffset,b.byteLength);
    check(b.length===r.spec.source.size&&sha(b)===r.spec.source.sha256,'TRANSFER_HASH_MISMATCH');
    return this.#tx(()=>{this.#db.prepare("UPDATE transfers SET state='COMMITTING',updated_at=? WHERE transfer_id=?").run(now(),id);return this.inspect(id)})
  }
  #receipt(r,state,code=null){
    const completed=state==='completed',body={transferId:r.transferId,operationId:r.operationId,owner:r.owner,sourceMachine:r.sourceMachine,destinationMachine:r.destinationMachine,sourcePin:r.sourcePin,destinationPin:r.destinationPin,specDigest:r.specDigest,state,offset:r.offset,size:completed?r.spec.source.size:null,sha256:completed?r.spec.source.sha256:null,code};
    return freeze({state,offset:body.offset,size:body.size,sha256:body.sha256,code,receiptDigest:receiptDigest(body)})
  }
  #seal(id,state,receipt){return this.#tx(()=>{this.#db.prepare('UPDATE transfers SET state=?,receipt_json=?,updated_at=? WHERE transfer_id=?').run(state,JSON.stringify(receipt),now(),id);return this.inspect(id)})}
  complete(id){
    let r=this.#known(id);if(TERMINAL.includes(r.state))return r;check(r.direction==='IN'&&r.state==='COMMITTING');this.#guard(r,'commit');let out;
    try{out=this.#dest.commit(r)}catch{out={status:'uncertain'}}
    if(out?.status==='created'||out?.status==='exact'){r=this.inspect(id);this.#guard(r,'complete');return this.#seal(id,'COMPLETED',this.#receipt(r,'completed'))}
    r=this.inspect(id);return this.#seal(id,'UNCERTAIN',this.#receipt(r,'uncertain','TRANSFER_UNCERTAIN'))
  }
  recoverCommit(id){
    let r=this.#known(id);if(TERMINAL.includes(r.state))return r;check(r.direction==='IN');
    if(r.state==='COMMITTING')return this.complete(id)
    if(r.state==='CANCEL_REQUESTED')return this.resume(id)
    this.#guard(r,'recover-commit')
    // No persisted intent: only inspect. Never turn a partial temp into a destination.
    let final
    try{final=this.#dest.inspectFinal(r)}catch{final=undefined}
    if(final===null)return this.resume(id)
    if(!Buffer.isBuffer(final)||final.length!==r.spec.source.size||sha(final)!==r.spec.source.sha256)
      return this.#seal(id,'UNCERTAIN',this.#receipt(r,'uncertain','TRANSFER_UNCERTAIN'))
    this.#guard(r,'complete')
    const receipt=this.#receipt({...r,offset:final.length},'completed')
    return this.#tx(()=>{
      this.#db.prepare("UPDATE transfers SET state='COMPLETED',offset=?,prefix_sha256=?,receipt_json=?,updated_at=? WHERE transfer_id=?")
        .run(final.length,prefixSha256(final),JSON.stringify(receipt),now(),id)
      return this.inspect(id)
    })
  }
  recordResult(id,receipt){
    const r=this.#known(id);check(r.direction==='OUT'&&exact(receipt,['state','offset','size','sha256','code','receiptDigest']));
    validateTransferResult(receipt,r.spec)
    if(r.receipt){check(same(r.receipt,receipt),'TRANSFER_CONFLICT');return r}
    const body={transferId:r.transferId,operationId:r.operationId,owner:r.owner,sourceMachine:r.sourceMachine,destinationMachine:r.destinationMachine,sourcePin:r.sourcePin,destinationPin:r.destinationPin,specDigest:r.specDigest,state:receipt.state,offset:receipt.offset,size:receipt.size,sha256:receipt.sha256,code:receipt.code};
    check(receipt.receiptDigest===receiptDigest(body),'TRANSFER_CONFLICT');const map={completed:'COMPLETED',canceled:'CANCELED',failed:'CANCELED',uncertain:'UNCERTAIN',held:'HELD'};check(map[receipt.state]);this.#guard(r,'result');return this.#seal(id,map[receipt.state],receipt)
  }
  markResultDelivered(id,receipt){
    const r=this.inspect(id);check(r,'TRANSFER_UNKNOWN');check(r.receipt&&same(r.receipt,receipt),'TRANSFER_CONFLICT');if(r.resultDelivered)return r;this.#guard(r,'result-delivered');
    return this.#tx(()=>{this.#db.prepare('UPDATE transfers SET result_delivered=1,updated_at=? WHERE transfer_id=?').run(now(),id);return this.inspect(id)})
  }
  requestCancel(id,code='TRANSFER_CANCELED'){
    const r=this.#known(id)
    check(isTransferError(code))
    if(r.receipt||r.state==='CANCEL_REQUESTED'||r.state==='COMMITTING')return r
    this.#guard(r,'cancel-request')
    return this.#tx(()=>{
      this.#db.prepare('INSERT INTO transfer_cancellations VALUES(?,?)').run(id,code)
      this.#db.prepare("UPDATE transfers SET state='CANCEL_REQUESTED',updated_at=? WHERE transfer_id=?").run(now(),id)
      return this.inspect(id)
    })
  }
  cancel(id,code='TRANSFER_CANCELED'){
    let r=this.inspect(id);check(r,'TRANSFER_UNKNOWN');if(r.state==='HELD')throw fail('RECONCILIATION_REQUIRED');if(TERMINAL.includes(r.state))return r;check(ERRORS.has(code));if(r.state==='COMMITTING')return this.complete(id);
    r=this.requestCancel(id,code)
    if(r.direction==='OUT')return r
    code=r.cancelCode??code
    if(r.direction==='IN')try{this.#dest.cleanup(r)}catch{return this.#seal(id,'UNCERTAIN',this.#receipt(r,'uncertain','TRANSFER_UNCERTAIN'))}
    r=this.inspect(id)
    if(code==='TRANSFER_UNCERTAIN')return this.#seal(id,'UNCERTAIN',this.#receipt(r,'uncertain',code))
    const state=code==='TRANSFER_CANCELED'?'canceled':'failed';this.#guard(r,'cancel');return this.#seal(id,'CANCELED',this.#receipt(r,state,code))
  }
  releaseCanceled(id,{peerReceiptMatches,pinsCurrent}){
    const r=this.inspect(id);check(r,'TRANSFER_UNKNOWN');check(r.state==='CANCELED'&&peerReceiptMatches===true&&pinsCurrent===true,'RECONCILIATION_REQUIRED');this.#guard(r,'release-canceled');
    if(r.direction==='IN')try{this.#dest.cleanup(r);check(this.#dest.destinationAbsent(r)===true,'RECONCILIATION_REQUIRED')}catch(e){if(e.code==='RECONCILIATION_REQUIRED')throw e;throw fail('RECONCILIATION_REQUIRED',e)}
    return this.#tx(()=>{this.#db.prepare('UPDATE transfers SET claim_key=NULL,temp_path=NULL,updated_at=? WHERE transfer_id=?').run(now(),id);return this.inspect(id)})
  }
  heldDigest(){
    const rows=this.#db.prepare("SELECT transfer_id,claim_key,receipt_json FROM transfers WHERE state='HELD' ORDER BY transfer_id").all()
    return sha(JSON.stringify(rows))
  }
  holdStaleEnrollment({localPin,peerPin}){
    check(pin(localPin)&&pin(peerPin));const rows=this.#db.prepare("SELECT * FROM transfers WHERE state!='HELD' AND (local_pin!=? OR peer_pin!=?)").all(localPin,peerPin).map(r=>this.#decode(r));
    for(const r of rows)this.#guard(r,'hold-stale-enrollment');
    return this.#tx(()=>{for(const r of rows)this.#db.prepare("UPDATE transfers SET state='HELD',receipt_json=?,updated_at=? WHERE transfer_id=?").run(JSON.stringify(this.#receipt(r,'held','RECONCILIATION_REQUIRED')),now(),r.transferId);return freeze({count:rows.length,transferIds:rows.map(r=>r.transferId)})})
  }
}
