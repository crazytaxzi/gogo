#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { createApp } from './app.mjs'

// This process consumes an already authenticated byte stream supplied by its parent.
// stdout belongs exclusively to the peer protocol.
let app
try {
  const {values,tokens} = parseArgs({tokens:true,options:{
    machine:{type:'string'},state:{type:'string'}
  }})
  if (tokens.length!==2 || process.stdin.isTTY || process.stdout.isTTY)
    throw Object.assign(new Error('Expected a stream pair and explicit arguments'),{code:'INVALID_CONFIG'})
  app = createApp({machine:values.machine,stateDir:values.state})
  app.attachPeer({input:process.stdin,output:process.stdout})
  process.once('beforeExit',()=>app.close())
} catch (error) {
  app?.close()
  console.error(/^[A-Z][A-Z_0-9]*$/.test(error.code)?error.code:'PEER_ERROR')
  process.exitCode = 1
}
