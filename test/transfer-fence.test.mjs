import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,rmSync,renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { createApp } from '../src/app.mjs'
import { identity, control } from './enrollment.test.mjs'
import { Transfers, deriveTransferId, transferSpecDigest } from '../src/transfer.mjs'
import { DatabaseSync } from 'node:sqlite'

const digest='0'.repeat(64)
const pin=id=>id.pin.replaceAll(':','').toLowerCase()
const spec={source:{machine:'East',path:'C:\\input.bin',size:1048576,sha256:digest},
  destination:{machine:'West',path:'D:\\out.bin'},mode:'create'}
const request={ref:'remote.file.transfer',target:'West',operationId:'transfer1',args:spec}
function setup(t){
  const root=mkdtempSync(join(tmpdir(),'link-fence-'))
  const apps=[]
  t.after(async()=>{for(const app of apps.reverse())await app.close();rmSync(root,{recursive:true,force:true})})
  return {root,open(machine='East'){
    const app=createApp({machine,stateDir:join(root,machine)})
    apps.push(app)
    return app
  }}
}
test('public transfer input is closed before routing or source access',async t=>{
  const app=setup(t).open()
  await assert.rejects(app.dispatch('capabilities.run',{...request,owner:'guest'}),{code:'INVALID_TRANSFER'})
  await assert.rejects(app.dispatch('capabilities.run',{...request,args:{...spec,method:'other'}}),{code:'INVALID_TRANSFER'})
  await assert.rejects(app.dispatch('capabilities.run',request),{code:'PEER_UNAVAILABLE'})
})
test('pinned TLS admission and replacement hold survive reopening',{skip:process.platform!=='win32'},async t=>{
  const {open,root}=setup(t)
  const a=identity('East'),b=identity('West'),c=identity('South')
  const east=open(),west=open('West')
  east.enroll(a.member,b.member,null)
  west.enroll(b.member,a.member,null)
  const left=new PassThrough(),right=new PassThrough()
  const one=east.attachPeer({input:right,output:left,credential:control(a,b),intervalMs:100})
  west.attachPeer({input:left,output:right,credential:control(b,a),intervalMs:100})
  for(let i=0;i<200&&!one.status().connected;i++)await delay(20)
  assert.equal(one.status().connected,true)
  await assert.rejects(east.dispatch('capabilities.run',request),{code:'PROTECTED_STATE'})
  const file=join(root,'East','transfers.sqlite')
  const original=new Transfers(file,'East',{assertPresent:()=>({size:1048576,sha256:digest})})
  const operationId='prior',owner='local-owner',localPin=pin(a),peerPin=pin(b)
  const transferId=deriveTransferId({operationId,owner,sourceMachine:'East',destinationMachine:'West',
    sourcePin:localPin,destinationPin:peerPin,specDigest:transferSpecDigest(spec)})
  try{original.claimOutgoing({operationId,owner,localPin,peerPin,transferId,spec})}
  finally{original.close()}
  east.enroll(a.member,c.member,b.pin)
  assert.equal(one.status().connected,false)
  await east.close()
  const reopened=open()
  const check=new DatabaseSync(file,{readOnly:true})
  try{
    const row=check.prepare('SELECT state FROM transfers WHERE transfer_id=?').get(transferId)
    assert.equal(row.state,'HELD')
  }finally{check.close()}
  await reopened.close()
  renameSync(file,file+'.old')
  assert.throws(()=>open(),{code:'RECONCILIATION_REQUIRED'})
})
