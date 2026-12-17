#!/usr/bin/env node
import { once } from 'node:events'
import { readFileSync, statSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { createApp } from './app.mjs'
import { connect } from 'node:net'
import { performance } from 'node:perf_hooks'

// Only the native parent provisions this per-process local status channel.
// Accept one short line, count transport time against freshness and fail closed.
function observer() {
  const name = process.env.TWIN_SESSION_CHANNEL
  delete process.env.TWIN_SESSION_CHANNEL
  if (process.platform!=='win32' || name===undefined) return undefined
  if (!/^TwinStatus-[a-f0-9]{32}$/.test(name)) return async()=>null
  return ()=>new Promise(resolve=>{
    const start=performance.now()
    const socket=connect('\\\\.\\pipe\\'+name)
    let message=''
    const timer=setTimeout(()=>finish(null),600)
    function finish(result) {
      clearTimeout(timer)
      socket.destroy()
      resolve(result)
    }
    socket.once('error',()=>finish(null))
    socket.once('close',()=>finish(null))
    socket.on('data',chunk=>{
      if (message.length+chunk.length>256) return finish(null)
      message+=chunk.toString('utf8')
      if (!message.includes('\n')) return
      try {
        const sample=JSON.parse(message)
        if (sample.status==='ready') {
          if (!Number.isSafeInteger(sample.ageMs) || sample.ageMs<0) return finish(null)
          sample.ageMs+=Math.ceil(performance.now()-start)
        }
        finish(sample)
      } catch { finish(null) }
    })
  })
}

function options() {
  const {values,tokens} = parseArgs({tokens:true, options:{
    machine:{type:'string'}, state:{type:'string'}, compact:{type:'boolean'},
    setup:{type:'boolean'}, config:{type:'string'}, recovery:{type:'string'}, preview:{type:'boolean'},
    'review-recovery':{type:'boolean'}, 'write-witness':{type:'string'}, 'no-jobs':{type:'boolean'}
  }})
  if (tokens.length !== Object.keys(values).length)
    throw Object.assign(new Error('Duplicate argument'), {code:'INVALID_CONFIG'})
  if ((!values.setup && (values.config!==undefined || values.recovery!==undefined || values.preview || values['review-recovery'])) ||
      (values.setup && values.compact) ||
      (!values.config && (values.recovery!==undefined || values.preview || values['review-recovery'])))
    throw Object.assign(new Error('Invalid setup arguments'),{code:'INVALID_CONFIG'})
  return values
}

function setupFile(file) {
  const stat = statSync(file)
  if (!stat.isFile() || stat.size>4096)
    throw Object.assign(new Error('Invalid setup document'),{code:'INVALID_INPUT'})
  const bytes = readFileSync(file)
  if (bytes.length>4096)
    throw Object.assign(new Error('Invalid setup document'),{code:'INVALID_INPUT'})
  return new TextDecoder('utf8',{fatal:true}).decode(bytes)
}

function setup(config,options) {
  const current = config.current()
  if (options.config===undefined) return current
  let values
  try { values = JSON.parse(setupFile(options.config)) }
  catch { throw Object.assign(new Error('Invalid startup document'),{code:'INVALID_INPUT'}) }
  const input = {revision:current.revision,values,reviewRecovery:options['review-recovery']===true}
  const candidate = config.preview(input)
  if (options.preview) return candidate
  if (options.recovery!==undefined) {
    const supplied = setupFile(options.recovery).replace(/\r\n/g,'\n')
    if (supplied!==candidate.documents['MCP-Recovery.md'])
      throw Object.assign(new Error('Invalid recovery document'),{code:'INVALID_INPUT'})
  } else if (candidate.documents['MCP-Recovery.md']!==current.documents['MCP-Recovery.md']) {
    throw Object.assign(new Error('Setup requires the reviewed recovery document'),{code:'REVIEW_REQUIRED'})
  }
  return config.save(input)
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
  let stopping=false
  const stop=()=>{stopping=true;process.stdin.destroy()}
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  try {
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
  } catch (error) {
    if (!stopping) throw error
  } finally {
    process.off('SIGINT',stop)
    process.off('SIGTERM',stop)
  }
}

try {
  const values = options()
  const app = createApp({machine:values.machine,stateDir:values.state,compact:values.compact,desktopStatus:observer(),
    writeWitnessPath:values['write-witness'],startJobs:!values.setup && !values['no-jobs']})
  try {
    if (values.setup) {
      const result = setup(app.settings.config,values)
      if (!process.stdout.write(JSON.stringify(result)+'\n')) await once(process.stdout,'drain')
    } else await serve(app)
  } finally { await app.close() }
} catch (error) {
  console.error(/^[A-Z][A-Z_0-9]*$/.test(error.code) ? error.code : 'SERVICE_ERROR')
  process.exitCode = 1
}
