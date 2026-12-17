#!/usr/bin/env node
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { freemem, totalmem, uptime } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { createApp } from './app.mjs'
import { Incidents } from './incidents.mjs'
import { tools as handlers } from './tools.mjs'

const configReads = new Map([['/api/config','current'],['/api/config/export','export']])
const configWrites = new Map([
  ['/api/config','save'],['/api/config/restore','restore'],['/api/config/import','import'],
  ['/api/config/preview','preview']
])
const toolboxReads = new Map([['/api/toolbox/handlers','handlers'],['/api/toolbox/export','export']])
const toolboxQueries = new Map([
  ['/api/toolbox/inspect','inspect'],['/api/toolbox/diff','diff'],
  ['/api/toolbox/test','test'],['/api/toolbox/preview-import','previewImport']
])
const toolboxWrites = new Set(['create','edit','enable','disable','delete','resolve'])
// A JSON string may expand a single byte to a six-byte escape.
const manifestBodyLimit = 6 * 2 * 1024 * 1024 + 4096
const toolboxBodyLimit = 128*1024
const legacyPaths = new Set(['/api/settings','/api/status','/api/action'])

const assets = new Map([
  ['/', ['index.html','text/html']],
  ['/style.css',['style.css','text/css']],
  ['/console.js',['console.js','text/javascript']]
])
const headers = {
  'Cache-Control':'no-store',
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Cross-Origin-Resource-Policy':'same-origin',
  'Referrer-Policy':'same-origin',
  'X-Content-Type-Options':'nosniff'
}
const errors = new Map([
  ...['INVALID_INPUT','INVALID_ID','INVALID_DEFINITION','INVALID_MANIFEST','INVALID_IMPORT',
    'INVALID_CHOICE','INVALID_OPERATION','INVALID_PATH','UNSAFE_PATH','FILE_TOO_LARGE'].map(code=>[code,400]),
  ['UNAUTHORIZED',401],['FORBIDDEN',403],['PROTECTED_TOOL',403],['PROTECTED_STATE',403],['EACCES',403],['EPERM',403],
  ['NOT_FOUND',404],['REVISION_NOT_FOUND',404],['METHOD_NOT_ALLOWED',405],
  ['BODY_TOO_LARGE',413],['MANIFEST_TOO_LARGE',413],['JSON_REQUIRED',415],
  ...['OPERATION_CONFLICT','OPERATION_UNKNOWN','STALE_REVISION','STALE_DECISION',
    'INVALID_DECISION','REVIEW_REQUIRED','NO_LAST_GOOD','CONFLICT','NO_CONFLICT','DELETED','TOOL_DISABLED',
    'TOOL_NOT_FOUND','TARGET_MISMATCH','READ_ONLY_REQUIRED','NO_CHANGE','WRITE_IN_PROGRESS'].map(code=>[code,409])
])

function check(valid,code='INVALID_INPUT') {
  if (!valid) throw Object.assign(new Error(code),{code})
}
function json(res,status,payload) {
  res.writeHead(status,{...headers,'Content-Type':'application/json; charset=utf-8'})
  res.end(JSON.stringify(payload))
}
function single(req,name) {
  const values = req.headersDistinct[name]
  return values?.length===1 ? values[0] : ''
}
async function body(req,maxBytes=4096) {
  check(/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(single(req,'content-type')) &&
    !req.headersDistinct['content-encoding'],'JSON_REQUIRED')
  const chunks = []
  let bytes = 0
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    bytes += chunk.length
    check(bytes<=maxBytes,'BODY_TOO_LARGE')
    chunks.push(chunk)
  }
  let data
  try { data = JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks))) }
  catch { check(false) }
  check(data && typeof data==='object' && !Array.isArray(data))
  return data
}

const localHandlers = new Set(handlers.map(tool=>tool.handler))
const decisions = new Map([['hold','Hold'],['release','Release'],['help','Assistance requested']])
const activityLimit = 100

function operator(machine,dispatch,incidents) {
  const read = (ref,args={})=>dispatch('capabilities.read',{ref,args})
  const recent = new Map()
  async function status() {
    const tools = []
    let offset = 0
    do {
      const page = await read('host.catalog.list',{offset,limit:50})
      for (const {id,title,description,handler,enabled,revision,conflict} of page.items) {
        if (localHandlers.has(handler)) tools.push({id,title,description,handler,enabled,revision,conflict})
      }
      offset = page.nextOffset
    } while (offset!==null)
    const heart = await read('host.mcp.heart')
    const lastIncident = heart.incidentId ?? incidents.latestIncident()
    const timeline = lastIncident ? incidents.timeline(lastIncident).slice(-activityLimit).reverse() : []
    const activity = timeline.map(({at,decision,state,closed,result})=>({
      at,action:decisions.get(decision) ?? (closed ? 'Incident closed' : 'Observation'),
      detail:closed ? (result ?? state) : state
    }))
    activity.push(...Array.from(recent.values()).reverse())
    activity.sort((a,b)=>Date.parse(b.at)-Date.parse(a.at))
    return {machine,updatedAt:new Date().toISOString(),heart,tools,activity:activity.slice(0,activityLimit),
      memory:{totalBytes:totalmem(),availableBytes:freemem()},uptimeSeconds:uptime()}
  }
  async function act(input) {
    const {action,operationId,...args} = input
    const toggle = action==='enable' || action==='disable'
    check(toggle || decisions.has(action))
    // Dispatch validates the remaining typed fields and the operation ID.
    const keys = toggle ? ['id','expectedRevision'] : ['incidentId','revision']
    check(Object.keys(args).length===keys.length && keys.every(key=>Object.hasOwn(args,key)))
    const ref = toggle ? 'host.catalog.'+action : 'host.incident.decide'
    if (!toggle) args.decision = action
    await dispatch('capabilities.run',{ref,args,target:machine,operationId})
    if (toggle && !recent.has(operationId)) {
      // A replay returns the original receipt. Never date it as a fresh effect.
      const {completedAt} = await read('host.operation.status',{operationId})
      recent.set(operationId,{at:completedAt,action:action==='enable'?'Enabled':'Disabled',detail:args.id})
      if (recent.size>activityLimit) recent.delete(recent.keys().next().value)
    }
    return {ok:true}
  }
  async function writeTool(action,{operationId,args,...extra}) {
    check(!Object.keys(extra).length && args && typeof args==='object' && !Array.isArray(args))
    let ref = 'host.catalog.'+action
    if (action==='import') {
      check(!Object.hasOwn(args,'action'))
      ref = 'host.catalog.edit'
      args = {...args,action:'import'}
    }
    const result = await dispatch('capabilities.run',{ref,args,target:machine,operationId})
    const receipt = await read('host.operation.status',{operationId})
    return {result,receipt}
  }
  return {status,act,writeTool}
}

export async function startConsole(options) {
  check(options && typeof options==='object' && Reflect.ownKeys(options).every(key=>['machine','stateDir','writeWitnessPath'].includes(key)) &&
    Object.hasOwn(options,'machine') && Object.hasOwn(options,'stateDir'),'INVALID_CONFIG')
  const {machine,stateDir,writeWitnessPath} = options
  const token = randomBytes(32).toString('base64url')
  const auth = Buffer.from('Bearer '+token)
  const app = createApp({machine,stateDir,compact:false,writeWitnessPath})
  let incidents, host
  const server = createServer({requestTimeout:10000,headersTimeout:5000},async(req,res)=>{
    try {
      check(single(req,'host')===host,'FORBIDDEN')
      const asset = assets.get(req.url)
      if (asset) {
        check(req.method==='GET','METHOD_NOT_ALLOWED')
        const [name,type] = asset
        const content = await readFile(new URL('./ui/'+name,import.meta.url))
        res.writeHead(200,{...headers,'Content-Type':type+'; charset=utf-8'})
        return res.end(content)
      }
      const reads = configReads.get(req.url)
      const writes = configWrites.get(req.url)
      const toolboxRead = toolboxReads.get(req.url)
      const toolboxQuery = toolboxQueries.get(req.url)
      const toolboxWrite = req.url==='/api/toolbox/action'
      const toolboxImport = req.url==='/api/toolbox/import'
      const existing = legacyPaths.has(req.url)
      check(reads || writes || existing || toolboxRead || toolboxQuery || toolboxWrite || toolboxImport,'NOT_FOUND')
      const reading = req.method==='GET'
      check(reading ? reads || toolboxRead : req.method==='POST' &&
        (writes || existing || toolboxQuery || toolboxWrite || toolboxImport),'METHOD_NOT_ALLOWED')
      if (!reading || req.headersDistinct.origin) check(single(req,'origin')==='http://'+host,'FORBIDDEN')
      const credentials = Buffer.from(single(req,'authorization'))
      check(credentials.length===auth.length && timingSafeEqual(credentials,auth),'UNAUTHORIZED')
      if (reading) return json(res,200,toolboxRead ? await app.toolbox[toolboxRead]() : app.settings.config[reads]())
      const manifest = toolboxImport || toolboxQuery==='previewImport'
      const data = await body(req,manifest ? manifestBodyLimit : toolboxQuery || toolboxWrite ? toolboxBodyLimit : undefined)
      if (toolboxQuery) return json(res,200,await app.toolbox[toolboxQuery](data))
      if (toolboxImport) return json(res,200,await api.writeTool('import',data))
      if (toolboxWrite) {
        const {action,...input} = data
        check(toolboxWrites.has(action))
        return json(res,200,await api.writeTool(action,input))
      }
      if (writes) return json(res,200,app.settings.config[writes](data))
      if (req.url==='/api/status') {
        check(!Object.keys(data).length)
        json(res,200,{...await api.status(),settings:app.settings.current()})
      } else if (req.url==='/api/settings') {
        json(res,200,app.settings.save(data))
      } else json(res,200,await api.act(data))
    } catch (error) {
      if (!req.complete) { res.setHeader('Connection','close'); req.resume() }
      const code = error.code==='ENOENT' ? 'NOT_FOUND' : errors.has(error.code) ? error.code : 'INTERNAL_ERROR'
      json(res,errors.get(code) ?? 500,{error:code})
    }
  })
  let api,closing
  function close() {
    return closing ??= new Promise((resolve,reject)=>{
      server.close(()=>{
        try {
          incidents?.close()
          app.close().then(resolve,reject)
        } catch (error) { reject(error) }
      })
      server.closeAllConnections()
    })
  }
  try {
    incidents = new Incidents(join(stateDir,'incidents.sqlite'),machine)
    api = operator(machine,app.dispatch,incidents)
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    host = '127.0.0.1:'+server.address().port
    return {url:'http://'+host+'/#token='+token,close}
  } catch (error) {
    await close()
    throw error
  }
}

if (import.meta.main) {
  try {
    const {values,tokens} = parseArgs({tokens:true,options:{
      machine:{type:'string'},state:{type:'string'},'parent-pipe':{type:'boolean'},'write-witness':{type:'string'}
    }})
    const owned = values['parent-pipe']===true
    check(tokens.length===Object.keys(values).length,'INVALID_CONFIG')
    const {url,close} = await startConsole({machine:values.machine,stateDir:values.state,writeWitnessPath:values['write-witness']})
    function stop() {
      if (owned) process.stdin.destroy()
      return close()
    }
    process.once('SIGINT',stop)
    process.once('SIGTERM',stop)
    if (owned) {
      // The private input pipe exists only for lifetime tracking. Never interpret data.
      process.stdin.once('end',stop).once('error',stop).once('data',stop).resume()
    }
    process.stdout.write(url+'\n')
  } catch (error) {
    console.error(error.code==='MACHINE_MISMATCH' ? error.code : 'CONSOLE_START_FAILED')
    process.exitCode = 1
  }
}
