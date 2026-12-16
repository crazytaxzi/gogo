// Cross-process Windows verification. No service registration or existing application state.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL, fileURLToPath } from 'node:url'

assert.equal(process.platform,'win32')
assert.ok(process.argv.length===3 || (process.argv.length===4 && process.argv[3]==='--stdio'))
const direct=process.argv[3]==='--stdio'
const exe = resolve(process.argv[2])
const parent = fileURLToPath(new URL('../refuse/', import.meta.url))
mkdirSync(parent,{recursive:true})
const work = mkdtempSync(join(parent,'wired-'))
const state = join(work,'state space')
mkdirSync(state)
const target = join(work,'café-測試.txt')
const machine='Atlas-7'
// A saved peer preference alone cannot make a physical target eligible for public calls.
const { createApp } = await import(pathToFileURL(join(dirname(exe),'src','app.mjs')))
const seed = createApp({machine,stateDir:state})
try {
  const {revision,values} = seed.settings.current()
  seed.settings.save({revision,values:{...values,peerId:'Borealis_2'}})
} finally { seed.close() }
const name='SentionceQA_'+randomUUID().replaceAll('-','')
const address='\\\\.\\pipe\\'+name
const content='controlled change ☕'
const original='original fixture'
writeFileSync(target,original)
const env={...process.env}
for (const k of Object.keys(env)) if (/^(path|node_path|node_options)$/i.test(k)) delete env[k]
env.PATH=join(process.env.SystemRoot,'System32')

async function bounded(promise,ms,label) {
  let timer
  try {
    return await Promise.race([promise,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('Timeout '+label)),ms)
    })])
  } finally { clearTimeout(timer) }
}

async function cycle(compact,fn) {
  const args=direct
    ? [join(dirname(exe),'src','main.mjs'),'--machine',machine,'--state',state]
    : ['--foreground','--machine',machine,'--state',state,'--pipe',name]
  if (compact) args.push('--compact')
  const child=spawn(direct?join(dirname(exe),'runtime','node.exe'):exe,args,{cwd:work,env,windowsHide:true,stdio:['pipe','pipe','inherit']})
  const exit=once(child,'exit')

  let socket
  try {
    if (!direct) {
      const out=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
      assert.equal((await bounded(out.next(),17000,'ready')).value,'READY '+name)
      socket=connect(address)
      await bounded(once(socket,'connect'),4000,'connect')
    }
    const messages=createInterface({input:socket??child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
    const writer=socket??child.stdin
    let n=0
    function send(data){ writer.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n') }
    async function exchange(method,params={}) {
      const id=++n
      send({method,params,id})
      const raw=await bounded(messages.next(),6500,method)
      assert.equal(raw.done,false,'unexpected EOF during '+method)
      const reply=JSON.parse(raw.value)
      assert.equal(reply.jsonrpc,'2.0')
      assert.equal(reply.id,id)
      return reply
    }
    async function rpc(method,params={}) {
      const reply=await exchange(method,params)
      assert.equal(reply.error,undefined)
      return reply.result
    }
    const hello=await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'Continuity',version:'1'}})
    assert.equal(hello.serverInfo.name,'Twin '+machine)
    send({method:'notifications/initialized'})
    assert.equal((await rpc('tools/list')).tools.length,compact?2:4)
    function call(mode,id,args={},operationId,physical=machine) {
      const params={ref:'host.'+id,args}
      if (compact) params.mode=mode
      if (operationId) Object.assign(params,{operationId,target:physical})
      return {name:'capabilities.'+(compact?'define':mode),arguments:params}
    }
    async function invoke(...values) {
      const response=await rpc('tools/call',call(...values))
      if(response.isError) throw Error(response.structuredContent.code)
      return response.structuredContent
    }
    const sendCall=(...values)=>send({method:'tools/call',params:call(...values),id:++n})
    const callReply=(...values)=>exchange('tools/call',call(...values))
    await fn(invoke,sendCall,callReply)
    child.stdin.end()
    const [code]=await bounded(exit,9000,'shutdown with attached stream')
    assert.equal(code,0)
  } finally {
    socket?.destroy()
    if (child.exitCode===null && child.signalCode===null) {
      child.stdin.end()
      await bounded(exit,4500,'cleanup').catch(()=>child.kill())
    }
  }
}

let stage, apply
await cycle(false,async (invoke,send,callReply)=>{
  const {sha256:expectedSha256}=await invoke('read','file.hash',{path:target})
  const request={path:target,content,expectedSha256}
  await assert.rejects(invoke('read','file.stage',request),/READ_ONLY_REQUIRED/)
  const rejected=await callReply('run','file.stage',request,'wrong-rpc','Borealis_2')
  assert.equal(rejected.error?.code,-32602)
  assert.equal(Object.hasOwn(rejected,'result'),false)
  const app=createApp({machine,stateDir:state})
  try {
    await assert.rejects(app.dispatch('capabilities.run',{
      ref:'host.file.stage',args:request,operationId:'wrong-dispatch',target:'Borealis_2'
    }),{code:'TARGET_MISMATCH'})
  } finally { app.close() }
  assert.equal(readFileSync(target,'utf8'),original)
  assert.equal(readdirSync(work).filter(n=>n.startsWith('.twin-')).length,0)
  stage=await invoke('run','file.stage',request,'stage')
  assert.equal(readFileSync(target,'utf8'),original)
  apply={path:target,stageId:stage.stageId,expectedSha256,sha256:stage.sha256}
  // Observe the filesystem without awaiting the apply response. Restart before the retry.
  send('run','file.apply',apply,'write')
  let found=false
  for (let n=0;n<250;n++) {
    try { if(readFileSync(target,'utf8')===content){found=true;break} }
    catch(error){if(error.code!=='ENOENT')throw error}
    await delay(15)
  }
  assert.ok(found,'no effect observed')
})
await cycle(true,async invoke=>{
  const claim=await invoke('read','operation.status',{operationId:'write'})
  assert.equal(claim.state,'COMPLETED')
  assert.equal(claim.target,machine)
  assert.equal(claim.tool,'file.apply')
  const replay=await invoke('run','file.apply',apply,'write')
  assert.deepEqual(await invoke('run','file.apply',apply,'write'),replay)
  assert.deepEqual(await invoke('read','operation.status',{operationId:'write'}),claim)
  assert.equal(readdirSync(work).filter(n=>n.startsWith('.twin-')).length,1)
  await assert.rejects(invoke('run','file.apply',{...apply,sha256:'a'.repeat(64)},'write'),/OPERATION_CONFLICT/)
  assert.equal(readFileSync(target,'utf8'),content)
  await invoke('run','file.rollback',{path:target,stageId:stage.stageId,expectedSha256:stage.sha256},'rollback')
  assert.equal(readFileSync(target,'utf8'),original)
  await invoke('run','file.apply',apply,'write')
  assert.equal(readFileSync(target,'utf8'),original,'late receipt replay repeated a reversed effect')
  await invoke('run','file.discard',{path:target,stageId:stage.stageId},'dispose')
  assert.equal(readdirSync(work).filter(n=>n.startsWith('.twin-')).length,0)
})
console.log(JSON.stringify({work,machine,transport:direct?'packaged-stdio':'service-pipe',profiles:[4,2],replay:'verified',rollback:'verified',stageCount:0}))
