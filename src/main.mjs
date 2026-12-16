#!/usr/bin/env node
import { once } from 'node:events'
import { parseArgs } from 'node:util'
import { createApp } from './app.mjs'

function options() {
  const {values,tokens} = parseArgs({tokens:true, options:{
    machine:{type:'string'}, state:{type:'string'}, compact:{type:'boolean'}
  }})
  if (tokens.length !== Object.keys(values).length)
    throw Object.assign(new Error('Duplicate argument'), {code:'INVALID_CONFIG'})
  return {machine:values.machine, stateDir:values.state, compact:values.compact}
}

// Leave room for a 1 MiB edit even with every byte escaped as a JSON code unit.
const maxBytes = 8 * 1024 * 1024
async function* frames(input) {
  const buffer = Buffer.allocUnsafe(maxBytes)
  let size = 0
  for await (const chunk of input) {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf(10,start)
      const stop = end < 0 ? chunk.length : end
      const next = size + stop - start
      if (next <= maxBytes) chunk.copy(buffer,size,start,stop)
      size = Math.min(maxBytes+1,next)
      if (end < 0) break
      yield size > maxBytes ? null : buffer.subarray(0,size)
      size = 0
      start = end+1
    }
  }
  if (size) yield size > maxBytes ? null : buffer.subarray(0,size)
}

async function serve(app) {
  const decoder = new TextDecoder('utf-8',{fatal:true})
  for await (const frame of frames(process.stdin)) {
    let message, response
    try {
      if (!frame) throw new RangeError()
      message = JSON.parse(decoder.decode(frame))
    } catch {
      response = {jsonrpc:'2.0',id:null,error:{code:-32700,message:frame?'Parse error':'Frame too large'}}
    }
    response ??= await app.handle(message)
    if (response !== undefined && !process.stdout.write(JSON.stringify(response)+'\n'))
      await once(process.stdout,'drain')
  }
}

try {
  const app = createApp(options())
  try { await serve(app) } finally { app.close() }
} catch (error) {
  console.error(/^[A-Z][A-Z_0-9]*$/.test(error.code) ? error.code : 'SERVICE_ERROR')
  process.exitCode = 1
}
