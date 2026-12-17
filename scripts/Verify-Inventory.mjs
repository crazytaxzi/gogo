// Run with Node and the absolute path to a built Windows package's Sentionce.Service.exe.
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join, normalize, parse, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const machine = 'Inventory-Check'
const budget = 2048
const eventHandlers = ['event.system','event.application']
const eventWindow = 1000
const handlers = ['drive.list','process.list','service.list',...eventHandlers]
const rpcService = 'RpcSs'
const maxPid = 2147483647
const localControls = new Set(['mcp.heart','incident.decide','operation.status',
  'catalog.list','catalog.branches','catalog.resolve','catalog.create','catalog.edit',
  'catalog.enable','catalog.disable','catalog.delete','catalog.import',
  'job.submit','job.status','job.cancel'])

// Never include process output, response bodies or exception messages in diagnostics.
class CheckFailure extends Error {}
function check(ok,label) {
  if (!ok) throw new CheckFailure(label)
}

function exact(value,keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key=>Object.hasOwn(value,key))
}

function checkBoundary(exe,options) {
  for (const args of [
    [],['drive.list','0'],['drive.list','0','1','extra'],['unknown','0','1'],
    ['process.list','-1','1'],['process.list','1000001','1'],['service.list','0','0'],
    ['service.list','0','101'],['drive.list','0','1.5'],['event.security','0','1'],
    ['Security','0','1'],['System','0','1'],['Application','0','1'],
    ['event.system','0','1','Security'],['event.application','0','1','Security'],
    ['process.inspect'],['process.inspect','0'],['process.inspect','01'],
    ['process.inspect','+1'],['process.inspect','1.5'],['process.inspect',String(maxPid+1)],
    ['process.inspect',String(maxPid),'extra'],
    ['process.stop'],['process.stop','0','2024-01-01T00:00:00.0000000Z'],
    ['process.stop','1','invalid'],['process.stop','1','2024-01-01T00:00:00.0000000Z','extra'],
    ['service.inspect'],['service.inspect','Rpc Ss'],['service.inspect','RpcSs*'],
    ['service.inspect','a'.repeat(257)],['service.inspect',rpcService,'extra']
  ]) {
    const result = spawnSync(exe,['--inventory',...args],options)
    check(!result.error && result.status>0 && !result.stdout.length && !result.stderr.length,
      'invalid inventory CLI arguments were not cleanly refused')
  }

  // The service name and numeric SERVICE_RUNNING state are independent of display language.
  const sc = join(process.env.SystemRoot,'System32','sc.exe')
  const query = spawnSync(sc,['query',rpcService],options)
  check(query.status===0 && /\bRpcSs\b/i.test(query.stdout) && /\b4\b/.test(query.stdout),
    'Windows did not confirm the running RPC service')
}

async function* frames(stdout) {
  let pending = Buffer.alloc(0)
  for await (const chunk of stdout) {
    pending = Buffer.concat([pending,chunk])
    check(pending.length<=512*1024,'oversized reply')
    let end
    while ((end=pending.indexOf(10))!==-1) {
      const frame = pending.subarray(0,end+1)
      pending = pending.subarray(end+1)
      yield {reply:JSON.parse(frame.toString('utf8')),bytes:frame.length}
    }
  }
  check(!pending.length,'incomplete reply')
}

function eventRecordId(item) {
  check(exact(item,['recordId','eventId','level','timeUtc','provider']),'unexpected event row fields')
  check(typeof item.recordId==='string' && /^[1-9][0-9]{0,18}$/.test(item.recordId),'invalid event record ID')
  const id = BigInt(item.recordId)
  check(id<=9223372036854775807n,'invalid event record ID')
  check(Number.isInteger(item.eventId) && item.eventId>=0 && item.eventId<=65535,'invalid event ID')
  check(item.level===null || (Number.isInteger(item.level) && item.level>=0 && item.level<=255),'invalid event level')
  check(typeof item.timeUtc==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(item.timeUtc) &&
    !item.timeUtc.startsWith('0000'),'invalid event UTC timestamp')
  const time = Date.parse(item.timeUtc)
  check(Number.isFinite(time) && new Date(time).toISOString()===item.timeUtc,'invalid event UTC timestamp')
  check(typeof item.provider==='string' && item.provider.length<=256 && item.provider.isWellFormed() &&
    /[^\p{White_Space}\ufeff]/u.test(item.provider) && !/\p{Cc}/u.test(item.provider),'invalid event provider')
  return id
}

function validateRows(handler,items) {
  const eventLog = eventHandlers.includes(handler)
  let previous
  for (const item of items) {
    let key
    if (eventLog) {
      key = eventRecordId(item)
    } else if (handler==='drive.list') {
      check(exact(item,['root','type']) && /^[A-Z]:\\$/i.test(item.root) &&
        ['Fixed','Removable','CDRom','Ram'].includes(item.type),
        'invalid drive row')
      key = item.root
    } else {
      const processRow = handler==='process.list'
      check(exact(item,processRow?['pid','name']:['name','status']) &&
        typeof item.name==='string' && item.name.length && !/[\\/]/.test(item.name),'invalid inventory row')
      if (processRow) {
        check(Number.isSafeInteger(item.pid) && item.pid>=0,'invalid PID')
        key = item.pid
      } else {
        check(['Stopped','StartPending','StopPending','Running','ContinuePending','PausePending','Paused']
          .includes(item.status),'invalid service status')
        key = item.name
      }
    }
    check(previous===undefined || (eventLog?previous>key:previous<key),'inventory page out of order')
    previous = key
  }
}

async function verifyCatalog(call,{nativeContracts,assertNativeContracts}) {
  const nativeIds = new Set(nativeContracts.map(({id})=>id))
  const catalog = new Map()
  const limit = 12
  let offset = 0
  do {
    const data = await call('read','catalog.list',{args:{offset,limit}})
    check(exact(data,['items','nextOffset']) && Array.isArray(data.items) &&
      data.items.length>0 && data.items.length<=limit &&
      (data.nextOffset===null || data.nextOffset===offset+data.items.length),'invalid catalog page')
    for (const row of data.items) {
      check(row && (nativeIds.has(row.id) || localControls.has(row.id)) && !catalog.has(row.id),
        'unexpected or duplicate catalog ID')
      check(row.handler===row.id && row.enabled===true && row.deleted===false && row.conflict===false,
        'unexpected fresh catalog entry')
      catalog.set(row.id,row)
    }
    offset = data.nextOffset
  } while (offset!==null)

  const descriptions = new Map()
  for (const [id,row] of catalog) {
    if (localControls.has(id)) continue
    const description = await call('describe',id)
    check(description.ref==='host.'+id && description.target===machine &&
      description.revision===row.revision,'catalog description does not match its entry')
    descriptions.set(id,description)
  }
  const rows = [...descriptions].map(([id,{handler,readOnly,inputSchema}])=>({id,handler,readOnly,inputSchema}))
  try { assertNativeContracts(rows) }
  catch { throw new CheckFailure('native catalog contracts did not match') }

  const control = await call('describe','catalog.create')
  const enumeration = control.inputSchema?.properties?.handler?.enum
  check(control.handler==='catalog.create' && control.ref==='host.catalog.create' &&
    control.target===machine && control.readOnly===false &&
    Array.isArray(enumeration) && enumeration.length===nativeIds.size &&
    new Set(enumeration).size===nativeIds.size && enumeration.every(id=>nativeIds.has(id)),
    'catalog creation handler enum did not match')
  return descriptions
}

async function verifyDetails(call,descriptions,pid) {
  const targets = [
    {handler:'process.inspect',selector:'pid',args:{pid},
      schema:{type:'integer',minimum:1,maximum:maxPid},
      invalid:[{},{pid:0},{pid:maxPid+1},{pid:1.5},{pid:String(pid)},{pid,extra:true}]},
    {handler:'service.inspect',selector:'name',args:{name:rpcService},
      schema:{type:'string',minLength:1,maxLength:256,pattern:'^[A-Za-z0-9._-]+$'},
      invalid:[{},{name:''},{name:'Rpc Ss'},{name:'RpcSs*'},{name:'a'.repeat(257)},
        {name:rpcService,extra:true}]}
  ]
  for (const {handler,selector,args,schema,invalid} of targets) {
    const description = descriptions.get(handler)
    check(description?.handler===handler && description.readOnly===true && description.available!==false &&
      isDeepStrictEqual(description.inputSchema,{type:'object',properties:{[selector]:schema},
        required:[selector],additionalProperties:false}),handler+' incorrect description')
    for (const badArgs of invalid) await call('read',handler,{args:badArgs},'INVALID_INPUT')
    await call('run',handler,{target:machine,operationId:handler.replace('.','-'),args},'WRITE_REQUIRED')
  }

  const processDetails = await call('read','process.inspect',{args:{pid},maxResponseBytes:budget})
  check(exact(processDetails,['pid','name','startedUtc','workingSetBytes']) &&
    processDetails.pid===pid && typeof processDetails.name==='string' && processDetails.name.toLowerCase()==='node',
    'incorrect fixture process details')
  const {startedUtc,workingSetBytes} = processDetails
  check(typeof startedUtc==='string' && !startedUtc.startsWith('0000') &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/.test(startedUtc),'invalid process start time')
  const milliseconds = startedUtc.slice(0,23)+'Z'
  const parsed = Date.parse(milliseconds)
  check(Number.isFinite(parsed) && new Date(parsed).toISOString()===milliseconds,'invalid process start time')
  check(typeof workingSetBytes==='string' && /^(?:0|[1-9][0-9]{0,18})$/.test(workingSetBytes) &&
    BigInt(workingSetBytes)<=9223372036854775807n,'invalid process working set')

  const serviceDetails = await call('read','service.inspect',{args:{name:rpcService},maxResponseBytes:budget})
  check(exact(serviceDetails,['name','status','canStop','canPauseAndContinue']) &&
    serviceDetails.name===rpcService && serviceDetails.status==='Running' &&
    typeof serviceDetails.canStop==='boolean' && typeof serviceDetails.canPauseAndContinue==='boolean',
    'incorrect RPC service details')

  // The odd maximum signed PID cannot name an allocated Windows process.
  await call('read','process.inspect',{args:{pid:maxPid},maxResponseBytes:budget},'PROCESS_NOT_FOUND')
  const missingService = ('SentionceVerificationMissing_'+randomUUID()).padEnd(256,'_')
  await call('read','service.inspect',{args:{name:missingService},maxResponseBytes:budget},'SERVICE_NOT_FOUND')
  await call('read','service.inspect',{args:{name:rpcService.toLowerCase()},maxResponseBytes:budget},
    'SERVICE_NOT_FOUND')
}

async function verifyProcessStop(call,descriptions,node,options,profile) {
  const description=descriptions.get('process.stop')
  const schema={type:'object',properties:{
    pid:{type:'integer',minimum:1,maximum:maxPid},
    startedUtc:{type:'string',minLength:28,maxLength:28,
      pattern:'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{7}Z$'}
  },required:['pid','startedUtc'],additionalProperties:false}
  check(description?.handler==='process.stop' && description.readOnly===false &&
    description.available!==false && isDeepStrictEqual(description.inputSchema,schema),
    'process.stop incorrect description')

  const target=spawn(node,['-e','setInterval(()=>{},1000)'],
    {...options,stdio:'ignore',timeout:90_000})
  let targetError=false
  target.once('error',()=>{targetError=true})
  const closed=new Promise(resolve=>target.once('close',(code,signal)=>resolve({code,signal})))
  try {
    check(Number.isInteger(target.pid) && target.pid>0,'disposable process did not start')
    const detail=await call('read','process.inspect',{args:{pid:target.pid},maxResponseBytes:budget})
    check(detail.pid===target.pid && typeof detail.startedUtc==='string','disposable process identity missing')
    const input={pid:target.pid,startedUtc:detail.startedUtc}
    await call('read','process.stop',{args:input},'READ_ONLY_REQUIRED')
    for (const args of [{},{pid:0,startedUtc:input.startedUtc},{pid:input.pid},
      {pid:input.pid,startedUtc:'2023-02-29T00:00:00.0000000Z'},{...input,extra:true}])
      await call('run','process.stop',{target:machine,operationId:'invalid-'+randomUUID(),args},'INVALID_INPUT')

    const last=Number(input.startedUtc.at(-2))
    const stale={...input,startedUtc:input.startedUtc.slice(0,-2)+((last+1)%10)+'Z'}
    await call('run','process.stop',{target:machine,operationId:'process-stale-'+profile,args:stale},
      'PROCESS_STALE')
    const survived=await call('read','process.inspect',{args:{pid:target.pid},maxResponseBytes:budget})
    check(survived.startedUtc===input.startedUtc,'stale identity changed the disposable process')

    const operationId='process-stop-'+profile
    const result=await call('run','process.stop',{target:machine,operationId,args:input})
    check(isDeepStrictEqual(result,{...input,exited:true}),'incorrect process.stop result')
    const timeout=new Promise((_,reject)=>setTimeout(()=>reject(new CheckFailure('process did not exit')),7000))
    await Promise.race([closed,timeout])
    check(!targetError && target.exitCode!==null,'disposable process exit was not observed')
    await call('read','process.inspect',{args:{pid:target.pid},maxResponseBytes:budget},'PROCESS_NOT_FOUND')
    check(isDeepStrictEqual(await call('run','process.stop',{target:machine,operationId,args:input}),result),
      'same-session process.stop receipt did not replay')
    return {operationId,args:input,result}
  } finally {
    if(target.exitCode===null && target.signalCode===null) target.kill('SIGKILL')
    await closed
  }
}

async function verifyProfile(profile,node,worker,options,contracts,replay) {
  const compact = profile==='compact'
  const child = spawn(node,[worker,'--machine',machine,'--state',join(options.cwd,profile),
    '--no-jobs',...(compact?['--compact']:[])],{...options,stdio:['pipe','pipe','ignore'],timeout:90_000})
  const closed = new Promise(resolve=>child.once('close',code=>resolve(code)))
  let failed = false
  child.on('error',()=>{failed=true})
  child.stdin.on('error',()=>{failed=true})
  const output = frames(child.stdout)
  let requests = 0, pages = 0, maxBudgetedBytes = 0, eventLogsWithRows = 0, eventContinuations = 0

  async function request(method,params={}) {
    const id = ++requests
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
    const {value} = await output.next()
    check(value && !failed && value.reply.jsonrpc==='2.0' && value.reply.id===id &&
      value.reply.result && !value.reply.error,'invalid or missing RPC response')
    if (params.arguments?.maxResponseBytes) {
      check(value.bytes<=budget,'reply exceeded the 2048-byte budget')
      maxBudgetedBytes = Math.max(maxBudgetedBytes,value.bytes)
    }
    return value.reply.result
  }

  async function call(mode,handler,params={},error) {
    const define = compact && mode!=='search'
    const name = 'capabilities.'+(define?'define':mode)
    const input = mode==='search'?{query:handler}:{ref:'host.'+handler,...(define && {mode}),...params}
    const result = await request('tools/call',{name,arguments:input})
    const data = result.structuredContent
    check(isDeepStrictEqual(JSON.parse(result.content[0].text),data),'inconsistent tool result')
    check(error ? result.isError===true && exact(data,['code']) && data.code===error : !result.isError,
      handler+' '+mode+' '+(error?'expected '+error:'failed'))
    return data
  }

  async function page(handler,offset,bounded=false,limit=100) {
    const data = await call('read',handler,{args:{offset,limit},...(bounded && {maxResponseBytes:budget})})
    check(exact(data,['items','nextOffset']) && Array.isArray(data.items) && data.items.length<=limit &&
      (data.nextOffset===null || (data.items.length && data.nextOffset===offset+data.items.length)),
      handler+' invalid page or continuation')
    if (eventHandlers.includes(handler)) {
      check(data.items.length<=Math.max(0,eventWindow-offset) &&
        (data.nextOffset===null || data.nextOffset<eventWindow),handler+' returned a page outside the event window')
    }
    validateRows(handler,data.items)
    pages++
    return data
  }

  // Snapshots can change between requests. Retry the PID search if an exit shifted a page boundary.
  async function find(handler,predicate,attempts=1) {
    for (let attempt=0;attempt<attempts;attempt++) {
      let offset = 0
      for (let i=0;i<64 && offset!==null;i++) {
        const data = await page(handler,offset)
        if (data.items.some(predicate)) return
        offset = data.nextOffset
      }
    }
    throw new CheckFailure(handler+' did not contain the expected OS entry')
  }

  try {
    const protocolVersion = '2025-11-25'
    const hello = await request('initialize',{protocolVersion,capabilities:{},
      clientInfo:{name:'inventory-verification',version:'1'}})
    check(hello.protocolVersion===protocolVersion && hello.serverInfo.name==='Twin '+machine,'initialization failed')
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    if (replay) {
      const {result,...request}=replay
      check(isDeepStrictEqual(await call('run','process.stop',{target:machine,...request}),result),
        'restart process.stop receipt did not replay')
      return {replayed:true}
    }
    const {tools} = await request('tools/list')
    check(isDeepStrictEqual(tools.map(tool=>tool.name).sort(),(compact?['define','search']:
      ['describe','read','run','search']).map(mode=>'capabilities.'+mode)),'unexpected public tools')

    const descriptions = await verifyCatalog(call,contracts)
    for (const handler of handlers) {
      const eventLog = eventHandlers.includes(handler)
      const {matches} = await call('search',handler)
      check(matches.some(item=>item.ref==='host.'+handler && item.readOnly),handler+' missing from search')
      const description = descriptions.get(handler)
      check(description.handler===handler && description.target===machine && description.readOnly===true &&
        description.available!==false && exact(description.inputSchema.properties,['offset','limit']),
        handler+' incorrect description')
      const invalidArgs = [{limit:0},{limit:101},{offset:-1},{offset:1000001},{limit:1.5},{command:'invalid'}]
      if (eventLog) {
        check(isDeepStrictEqual(description.inputSchema,{
          type:'object',properties:{offset:{type:'integer',minimum:0,maximum:1000000,default:0},
            limit:{type:'integer',minimum:1,maximum:100,default:25}},required:[],additionalProperties:false
        }),handler+' incorrect paging schema')
        invalidArgs.push({channel:'Security'},{log:'Security'},{query:'*'})
      }
      for (const args of invalidArgs)
        await call('read',handler,{args},'INVALID_INPUT')
      await call('run',handler,{target:machine,operationId:handler.replace('.','-'),args:{}},'WRITE_REQUIRED')
      const first = await page(handler,0,true)
      if (eventLog) {
        // A fresh snapshot can shift ranks or be cleared between requests.
        const start = first.nextOffset===null && first.items.length>1?await page(handler,0,true,1):first
        if (start.nextOffset!==null) {
          await page(handler,start.nextOffset,true)
          eventContinuations++
        }
        const last = await page(handler,eventWindow-1,true)
        await page(handler,eventWindow,true)
        if (first.items.length || last.items.length) eventLogsWithRows++
        continue
      }
      check(first.items.length,handler+' returned no entries')
      if (handler==='service.list') {
        check(first.nextOffset!==null && first.items.length<100,'service page did not exercise the budget')
        const next = await page(handler,first.nextOffset,true)
        check(next.items.length && first.items.at(-1).name<next.items[0].name,'service paging did not advance')
      }
    }
    check(eventLogsWithRows>0,'neither event log returned a row')
    await find('drive.list',item=>item.root.toUpperCase()===parse(node).root.toUpperCase())
    await find('process.list',item=>item.pid===child.pid && item.name.toLowerCase()==='node',3)
    await find('service.list',item=>item.name.toLowerCase()===rpcService.toLowerCase() && item.status==='Running')
    await verifyDetails(call,descriptions,child.pid)
    const stop=await verifyProcessStop(call,descriptions,node,options,profile)
    return {summary:{profile,requests,pages,maxBudgetedBytes,eventLogsWithRows,eventContinuations,
      nativeContracts:descriptions.size,processStop:true},stop}
  } finally {
    child.stdin.end()
    const code = await closed
    check(!failed && code===0,'packaged worker did not shut down cleanly')
  }
}

async function main() {
  const exe = process.argv[2]
  check(process.platform==='win32','Windows required')
  check(process.argv.length===3 && /^[A-Za-z]:\\/.test(exe) && normalize(exe)===exe &&
    basename(exe)==='Sentionce.Service.exe','expected a local drive path to Sentionce.Service.exe')
  const device = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/i
  for (const part of exe.slice(3).split('\\')) {
    check(!/[\x00-\x1f<>:"|?*]|[ .]$/.test(part) &&
      !device.test(part.split('.')[0].replace(/ +$/,'')),'invalid package path')
  }
  const contracts = await import('./NativeContracts.mjs')
  const root = dirname(exe), node = join(root,'runtime','node.exe'), worker = join(root,'src','main.mjs')
  for (const file of [exe,node,worker])
    check(lstatSync(file,{throwIfNoEntry:false})?.isFile() && relative(file,realpathSync.native(file))==='',
      'missing or aliased package file '+basename(file))
  const refuse = join(import.meta.dirname,'..','refuse')
  mkdirSync(refuse,{recursive:true})
  check(lstatSync(refuse).isDirectory(),'invalid scratch directory')
  const cwd = mkdtempSync(join(refuse,'inventory-'))
  try {
    const env = {...process.env}
    delete env.TWIN_SESSION_CHANNEL
    const options = {cwd,env,windowsHide:true,timeout:10_000,killSignal:'SIGKILL'}
    checkBoundary(exe,options)
    const results = []
    for (const profile of ['standard','compact']) {
      const checked=await verifyProfile(profile,node,worker,options,contracts)
      await verifyProfile(profile,node,worker,options,contracts,checked.stop)
      results.push(checked.summary)
    }
    return results
  } finally {
    rmSync(cwd,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  }
}

try {
  console.log(JSON.stringify({inventory:'PASS',profiles:await main()}))
} catch (error) {
  console.error('Inventory verification failed - '+(error instanceof CheckFailure?error.message:'unexpected failure'))
  process.exitCode = 1
}
