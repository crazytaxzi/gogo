#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { validId } from './settings.mjs'

function options() {
  const {values,tokens} = parseArgs({tokens:true,options:{
    machine:{type:'string'},state:{type:'string'},'write-witness':{type:'string'}
  }})
  const {machine,state,'write-witness':writeWitnessPath}=values
  if (tokens.length!==Object.keys(values).length || !validId(machine) ||
      (writeWitnessPath!==undefined && !isAbsolute(writeWitnessPath)) ||
      !state || !isAbsolute(state)) throw new Error('INVALID_CONFIG')
  return {machine,state,writeWitnessPath}
}

async function probe({machine,state,writeWitnessPath}) {
  const main = fileURLToPath(new URL('./main.mjs',import.meta.url))
  const args = [main,'--machine',machine,'--state',state,'--no-jobs']
  if (writeWitnessPath!==undefined) args.push('--write-witness',writeWitnessPath)
  const child = spawn(process.execPath,args,{windowsHide:true})
  const closed = new Promise(resolve=>child.once('close',resolve))
  const lines = createInterface({input:child.stdout,crlfDelay:Infinity})
  const responses = lines[Symbol.asyncIterator]()
  const timer = setTimeout(()=>child.kill('SIGKILL'),10000)
  let stderr = '', stage = 'INITIALIZE_FAILED'
  child.stderr.on('data',data=>{stderr=(stderr+data).slice(-1024)})
  function abort() { lines.close(); child.kill('SIGKILL') }
  for (const stream of [child,child.stdin,child.stdout,child.stderr,lines]) stream.on('error',abort)
  function send(method,params,id) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
  }
  async function request(id,method,params) {
    send(method,params,id)
    const response = JSON.parse((await responses.next()).value)
    if (response.jsonrpc!=='2.0' || response.id!==id || response.error ||
        !response.result || response.result.isError) throw new Error(stage)
    return response.result
  }
  let compact = false
  async function read(id,ref) {
    const result = await request(id,'tools/call',
      {name:compact?'capabilities.define':'capabilities.read',arguments:compact?{ref,mode:'read'}:{ref}})
    if (result.structuredContent?.machine!==machine) throw new Error(stage)
    return result.structuredContent
  }
  try {
    const protocolVersion = '2025-11-25'
    const hello = await request(1,'initialize',{protocolVersion,capabilities:{},
      clientInfo:{name:'Twin check',version:'1'}})
    if (hello.protocolVersion!==protocolVersion || typeof hello.serverInfo?.name!=='string' || !hello.serverInfo.name)
      throw new Error(stage)
    send('notifications/initialized')
    stage = 'LIST_FAILED'
    const {tools} = await request(2,'tools/list',{})
    const names = new Set(tools.map(tool=>tool.name))
    compact = tools.length===2 && names.has('capabilities.define') && names.has('capabilities.search')
    if (!compact && (tools.length!==4 || !['search','describe','read','run'].every(name=>names.has('capabilities.'+name))))
      throw new Error(stage)
    stage = 'SYSTEM_INFO_FAILED'
    const {platform,arch} = await read(3,'host.system.info')
    if (platform!==process.platform || arch!==process.arch) throw new Error(stage)
    stage = 'HEART_FAILED'
    const heart = await read(4,'host.mcp.heart')
    if (typeof heart.state!=='string' || !/^[A-Z_]{1,64}$/.test(heart.state)) throw new Error(stage)
    stage = 'SHUTDOWN_FAILED'
    child.stdin.end()
    if (!(await responses.next()).done || await closed!==0) throw new Error(stage)
    // A new child cannot attest to the supervisor's service, Internet or peer observations.
    return {ok:true,machine,platform,incidentState:heart.state,...(heart.jobs && {jobs:heart.jobs})}
  } catch {
    abort()
    await closed
    return {ok:false,machine,error:stderr.trim().endsWith('MACHINE_MISMATCH')?'MACHINE_MISMATCH':stage}
  } finally {
    clearTimeout(timer)
    lines.close()
  }
}

let result
try {
  const config = options()
  result = await probe(config).catch(()=>({ok:false,error:'PROBE_FAILED'}))
} catch { result = {ok:false,error:'INVALID_CONFIG'} }
console.log(JSON.stringify({...result,scope:'transient-stdio',checkedAt:new Date().toISOString()}))
if (!result.ok) process.exitCode = 1
