#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { Socket } from 'node:net'
import { createApp } from './app.mjs'

// Only a trusted local launcher supplies descriptor 3. It is independent of the
// peer-controlled duplex stream. No credentials in argv, environment or files.
async function readControl(stream) {
  const chunks=[]
  let bytes=0
  for await (const chunk of stream) {
    bytes+=chunk.length
    if (bytes>131072) throw new Error('Oversized control message')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
let app
try {
  const {values,tokens}=parseArgs({tokens:true,options:{
    peer:{type:'string'},machine:{type:'string'},state:{type:'string'},enroll:{type:'boolean'},
    'write-witness':{type:'string'}
  }})
  if (tokens.length!==Object.keys(values).length || process.stdin.isTTY || process.stdout.isTTY)
    throw Object.assign(new Error('Invalid private channel'),{code:'INVALID_CONFIG'})
  app=createApp({machine:values.machine,peerMachine:values.peer,stateDir:values.state,
    writeWitnessPath:values['write-witness'],startJobs:false})
  const control=await readControl(new Socket({fd:3,readable:true,writable:false}))
  if (values.enroll) {
    const receipt=Object.hasOwn(control,'peer')?app.enroll(control.local,control.peer,control.previous):app.register(control.local)
    process.stdout.write(JSON.stringify(receipt)+'\n')
    await app.close()
  } else {
    const credential={...control,pfx:Buffer.from(control.pfx,'base64')}
    try { app.attachPeer({input:process.stdin,output:process.stdout,credential}) }
    finally { credential.pfx.fill(0) }
    process.once('beforeExit',async()=>{ await app.close() })
  }
} catch (error) {
  await app?.close()
  console.error(/^[A-Z][A-Z_0-9]*$/.test(error.code)?error.code:'PEER_ERROR')
  process.exitCode=1
}
