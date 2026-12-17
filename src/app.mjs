import { isAbsolute } from 'node:path'
import { openState } from './continuity.mjs'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { Catalog } from './catalog.mjs'
import { Incidents } from './incidents.mjs'
import { Jobs, JobSchedulerFault, jobIdPattern } from './jobs.mjs'
import { Operations, resolveTarget } from './operations.mjs'
import { validId, validPeer } from './settings.mjs'
import { createProtocol } from './protocol.mjs'
import { tools, FileGuardRefusal, createsFile, checkCreateName, filePrecondition, filePostcondition, releaseRecoveryProof } from './tools.mjs'

function check(ok, code='INVALID_INPUT') {
  if (!ok) throw Object.assign(new Error(code),{code})
}
const record = v => v !== null && typeof v === 'object' &&
  [Object.prototype,null].includes(Object.getPrototypeOf(v))
const shape = (properties, required=Object.keys(properties)) =>
  ({type:'object', properties, required, additionalProperties:false})
const string = {type:'string',minLength:1}
const operationId = {...string,pattern:'^[a-zA-Z0-9_-]{1,128}$'}
const limit = {type:'integer',minimum:1,maximum:50}
const offset = {type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER}
const io = new Map(tools.map(tool=>[tool.id,tool]))
// These published native roots precede extensible registration. Keep their
// seed revisions fixed, including the original catalog management enum order.
const publishedNativeIds = ['system.info','file.inspect','file.read','file.hash','directory.list','file.search',
  'file.stage','file.apply','file.rollback','file.recover','file.discard']
const publishedNative = new Set(publishedNativeIds)
const id = {...string,maxLength:160,pattern:'^(?!(?:remote|host)\\.)[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)*$'}
const expectedRevision = {...string,pattern:'^[a-f0-9]{64}$'}
const localOwner = 'local-owner'
const jobControlLimit = 8
const jobId = {...string,pattern:jobIdPattern}
const jobName = /^job\.(submit|status|cancel)(?:_[1-9][0-9]*)?$/
const localJob = Symbol('localJob')
const jobDefinitions = [
  {handler:'job.submit',title:'Submit hash job',description:'Queue a local file hash at the selected tool revision.',
    readOnly:false,inputSchema:shape({ref:{...string,maxLength:167},expectedRevision,
      args:shape({path:io.get('file.hash').inputSchema.properties.path})})},
  {handler:'job.status',title:'Get job status',description:'Read a local job’s progress, result or failure.',
    readOnly:true,inputSchema:shape({jobId})},
  {handler:'job.cancel',title:'Cancel job',description:'Request cancellation of a local job.',
    readOnly:false,inputSchema:shape({jobId})}
]
const jobTools = new Map(jobDefinitions.map(tool=>[tool.handler,{...tool,id:tool.handler,
  revision:createHash('sha256').update(JSON.stringify(tool)).digest('hex')}]))
const definition = {id,title:{...string,maxLength:256},description:{...string,maxLength:8192},
  handler:{type:'string',enum:[...io.keys()]}, tags:{type:'array',items:{...string,maxLength:80},maxItems:64}}
const required = ['id','title','description','handler']
const manifest = {type:'string',maxLength:2**21}
const importInput = shape({manifest,expectedRevision})
const taggedImportInput = shape({action:{type:'string',enum:['import']},manifest,expectedRevision})
const manifestImport = {id:'catalog.import',title:'Import catalog enablement',
  description:'Apply reviewed comment changes to the editable manifest.',handler:'catalog.import',inputSchema:importInput}
const importTool = {...manifestImport,readOnly:false}
const importRow = {...manifestImport,enabled:true,deleted:false,conflict:false,
  revision:createHash('sha256').update(JSON.stringify(manifestImport)).digest('hex')}
function jobRows(catalog) {
  return [...jobTools.values()].map(tool=>{
    let id=tool.id
    for (let suffix=2;catalog.get(id);suffix++) id=tool.id+'_'+suffix
    const {readOnly,...fields}=tool
    return {...fields,id,enabled:true,deleted:false,conflict:false,[localJob]:true}
  })
}

function localRows(catalog) {
  const rows=jobRows(catalog)
  if (!catalog.get(importRow.id)) rows.push(importRow)
  return rows
}

function catalogRows(catalog) {
  return [...catalog.list(),...structuredClone(localRows(catalog))].sort((a,b)=>a.id<b.id?-1:1)
}

function matchesLocal(row,query) {
  const terms=query.toLowerCase().match(/[\p{L}\p{N}]+/gu)
  const words=[row.id,row.handler,row.title,row.description,row[localJob]?'jobs':'']
    .join(' ').toLowerCase().match(/[\p{L}\p{N}]+/gu)
  return terms?.every(term=>words.some(word=>word.startsWith(term)))
}

function readiness(reason) {
  return reason ? {available:false,reason} : {}
}

function bindDefinition(fields) {
  return {...fields,inputSchema:io.get(fields.handler).inputSchema}
}

function catalogSeed({id,title,description,handler,inputSchema}) {
  if (id==='catalog.create' || id==='catalog.edit') {
    const {properties}=inputSchema
    inputSchema={...inputSchema,properties:{...properties,
      handler:{...properties.handler,enum:publishedNativeIds}}}
  }
  return {id,title,description,handler,inputSchema}
}

// Only evaluate our own closed schemas. Catalog data cannot introduce validation code.
function validate(value,spec) {
  if (spec.enum) check(spec.enum.includes(value))
  switch (spec.type) {
    case 'object':
      check(record(value))
      for (const key of spec.required ?? []) check(Object.hasOwn(value,key))
      if (spec.properties) for (const key of Reflect.ownKeys(value)) {
        check(Object.hasOwn(spec.properties,key))
        validate(value[key],spec.properties[key])
      }
      break
    case 'integer':
      check(Number.isSafeInteger(value) && value>=spec.minimum && value<=spec.maximum)
      break
    case 'string':
      check(typeof value==='string' && value.isWellFormed() &&
        value.length>=(spec.minLength??0) && value.length<=(spec.maxLength??Infinity) &&
        (!spec.pattern || new RegExp(spec.pattern).test(value)))
      break
    case 'array':
      check(Array.isArray(value) && value.length<=spec.maxItems)
      for (const item of value) validate(item,spec.items)
      break
    default: check(false,'INVALID_SCHEMA')
  }
}

// Availability is a local observation, never an authorization decision or a peer claim.
async function desktopObservation(readStatus) {
  if (!readStatus) return {status:'unconfigured'}
  try {
    const {status,ageMs}=await readStatus()
    if (status==='ready' && Number.isSafeInteger(ageMs) && ageMs>=0 && ageMs<3000)
      return {status,ageMs}
    if (['waiting','unavailable','stopped'].includes(status)) return {status}
  } catch { /* A missing observer must not fail the remaining health report. */ }
  return {status:'unknown'}
}

function management(verifiedStatus,incidents,desktopStatus,schedulerStatus) {
  const entries = new Map()
  function add(id,title,description,readOnly,inputSchema,invoke) {
    entries.set(id,{id,title,description,handler:id,readOnly,inputSchema,invoke})
  }
  add('mcp.heart','Service health','Read the latest local supervisor observation and incident.',true,
    shape({}),async()=>{
      const desktop=await desktopObservation(desktopStatus)
      const jobs=schedulerStatus()
      return {desktop,...incidents.current(),...(jobs.state==='blocked' && {jobs})}
    })
  add('incident.decide','Record incident decision','Respond to a current incident revision.',false,
    shape({incidentId:string,revision:{type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER},
      decision:{type:'string',enum:['hold','help','release']}}),args=>{
      const active = incidents.current()
      check(active.incidentId===args.incidentId && active.revision===args.revision,'STALE_DECISION')
      return incidents.decide(args)
    })
  add('operation.status','Operation status','Inspect a local write receipt without inputs or result.',true,
    shape({operationId}),({operationId})=>{
      const receipt = verifiedStatus(operationId)
      check(receipt,'OPERATION_NOT_FOUND')
      const {target,tool,revision,state,createdAt,completedAt} = receipt
      return {operationId,target,tool,revision,state,createdAt,completedAt,
        ...(receipt.result?.declined && {declined:receipt.result.declined})}
    })
  add('catalog.list','List catalog','Inspect definitions, including disabled and conflicting entries.',true,
    shape({offset,limit},[]),
    ({offset=0,limit=20},catalog)=>{
      const rows = catalogRows(catalog)
      const items = rows.slice(offset,offset+limit)
      return {items,nextOffset:offset+limit<rows.length?offset+limit:null}
    })
  add('catalog.branches','Inspect catalog branches','Read current branches and deletion records for a tool.',
    true,shape({id}),({id},catalog)=>({branches:catalog.branches(id)}))
  add('catalog.resolve','Resolve catalog conflict',
    'Choose a current branch revision. Keep that branch’s deletion or enablement state.',
    false,shape({id,expectedRevision,choice:expectedRevision}),({id,expectedRevision,choice},catalog)=>{
      const row = catalog.get(id)
      check(row?.revision===expectedRevision,'STALE_REVISION')
      check(row.conflict,'NO_CONFLICT')
      const selected = catalog.branches(id).find(branch=>branch.revision===choice)
      check(selected,'INVALID_CHOICE')
      const {revision,enabled,deleted,conflict,...fields} = selected
      check(io.has(fields.handler) && isDeepStrictEqual(fields.inputSchema,io.get(fields.handler).inputSchema),
        'INVALID_DEFINITION')
      return catalog.resolve(id,expectedRevision,deleted?null:fields,enabled)
    })
  function put({expectedRevision=null,...fields},catalog) {
    return catalog.put(bindDefinition(fields),expectedRevision)
  }
  add('catalog.create','Create tool','Bind a new catalog name to a local handler.',false,
    shape(definition,required),put)
  add('catalog.edit','Edit tool','Replace a definition at the expected revision.',false,
    shape({...definition,expectedRevision},[...required,'expectedRevision']),put)
  for (const action of ['enable','disable','delete']) {
    add('catalog.'+action,action[0].toUpperCase()+action.slice(1)+' tool',
      'Change a catalog entry at the expected revision.',false,shape({id,expectedRevision}),
      ({id,expectedRevision},catalog)=>action==='delete'?catalog.remove(id,expectedRevision):
        catalog.setEnabled(id,action==='enable',expectedRevision))
  }
  return entries
}

// Item or byte limits are upper bounds. The actual reply also has to fit its
// connection's JSON-RPC budget, including the two encoded tool representations.
function largestPrefix(length,makePage,fits) {
  let best, low=1, high=length
  while (low<=high) {
    const count = Math.floor((low+high)/2)
    const page = makePage(count)
    if (fits(page)) {
      best=page
      low=count+1
    } else high=count-1
  }
  return best
}

function boundedList(result,key,offset,fits,summary) {
  const items = result[key]
  if (!items.length || fits(result)) return result
  const resume = result.nextOffset ?? null
  const window = page => ({...result,[key]:page,
    nextOffset:page.length<items.length ? offset+page.length : resume})
  const page = largestPrefix(items.length,count=>window(items.slice(0,count)),fits)
  return page ?? window([summary(items[0])])
}

function boundedFile(result,fits) {
  if (!result.bytes || fits(result)) return result
  const utf8 = result.encoding==='utf8'
  const units = utf8 ? Array.from(result.data) : Buffer.from(result.data,'base64')
  return largestPrefix(units.length,count=>{
    const data = utf8 ? units.slice(0,count).join('') : units.subarray(0,count).toString('base64')
    const bytes = utf8 ? Buffer.byteLength(data) : count
    return {...result,data,bytes,eof:result.offset+bytes>=result.size}
  },fits) ?? result
}

function modeFor(compact,name,params) {
  check(record(params))
  if (compact) check(name==='capabilities.define')
  else check(['capabilities.describe','capabilities.read','capabilities.run'].includes(name))
  const mode = compact ? (Object.hasOwn(params,'mode')?params.mode:'describe') : name.slice('capabilities.'.length)
  const fields = {ref:string}
  if (compact) fields.mode = {type:'string',enum:['describe','read','run']}
  if (mode!=='describe') fields.args = {type:'object'}
  if (mode==='run') Object.assign(fields,{operationId,target:{type:'string'}})
  if (mode==='run') check(validId(params.target))
  validate(params,shape(fields,mode==='run'?['ref','target','operationId']:['ref']))
  return mode
}

// Persist definitive refusals as outcomes. Unexpected exceptions retain an uncertain claim.
const managementRefusals = new Set(['STALE_DECISION','INVALID_DECISION','STALE_REVISION','INVALID_DEFINITION',
  'INVALID_CHOICE','NO_CONFLICT','CONFLICT','DELETED','INVALID_INPUT','INVALID_MANIFEST','MANIFEST_TOO_LARGE'])
const jobRefusals = new Set(['STALE_REVISION','TOOL_NOT_FOUND','TOOL_DISABLED','CONFLICT','JOB_UNSUPPORTED',
  'JOB_QUEUE_FULL','JOB_NOT_FOUND','TARGET_MISMATCH','INVALID_INPUT','INVALID_REFERENCE','PEER_UNAVAILABLE',
  'PROTECTED_STATE','JOB_SCHEDULER_DISCONTINUITY','JOB_SCHEDULER_UNAVAILABLE','UNSAFE_STATE',
  'JOB_ALIAS_CHANGED','JOB_STORE_BUSY'])

// All catalog snapshots contain the initial built-ins, even after edits and deletion.
// Treat every history as untrusted, including earlier versions of deleted entries.
function verifyCatalog(packet,handlers,internal) {
  check(Array.isArray(packet?.changes),'INVALID_IMPORT')
  const missing = new Set(handlers.keys())
  for (const change of packet.changes) {
    const entry = change?.definition
    check(record(entry) && typeof entry.id==='string' && !/^(host|remote)\./.test(entry.id),
      'INVALID_IMPORT')
    const seed = handlers.get(entry.id)
    if (seed && change.parents?.length===0) {
      if (internal.has(entry.id) || publishedNative.has(entry.id)) {
        check(missing.delete(entry.id) && isDeepStrictEqual(entry,catalogSeed(seed)),'INVALID_IMPORT')
        continue
      }
      // Before this native handler was introduced, the owner could already use
      // the same catalog ID. Keep that history, including deletion records.
      missing.delete(entry.id)
    }
    const local = handlers.get(entry.handler)
    check(local && !internal.has(entry.id) && !internal.has(entry.handler) &&
      isDeepStrictEqual(entry.inputSchema,local.inputSchema),'INVALID_IMPORT')
  }
  check(missing.size===0,'INVALID_IMPORT')
}

export function createApp(options) {
  check(record(options) && Reflect.ownKeys(options).every(key=>
    ['machine','stateDir','compact','desktopStatus','peerMachine','writeWitnessPath','startJobs'].includes(key)),'INVALID_CONFIG')
  check(options.desktopStatus===undefined || typeof options.desktopStatus==='function','INVALID_CONFIG')
  check(options.startJobs===undefined || typeof options.startJobs==='boolean','INVALID_CONFIG')
  const {machine,stateDir} = options
  check(validId(machine) && (options.compact===undefined || typeof options.compact==='boolean') &&
    (options.peerMachine===undefined || validPeer(machine,options.peerMachine)) &&
    typeof stateDir==='string' && isAbsolute(stateDir) && !stateDir.includes('\0'),'INVALID_CONFIG')
  const stores = []
  const webRequests=new AbortController()
  let peer,candidate,lastLinkStatus,jobs,shutdown
  let pendingJobControls=0, jobControlTail=Promise.resolve()
  function close() {
    if (shutdown) return shutdown
    webRequests.abort()
    candidate?.close()
    peer?.close()
    function finish() {
      const stopped=jobs?.close() ?? Promise.resolve()
      while (stores.length) stores.pop().close()
      return stopped
    }
    shutdown=pendingJobControls?jobControlTail.then(finish):finish()
    return shutdown
  }
  try {
    const {incidents,operations,operationsFile,internal,handlers,catalog,assertPresent,protectedPath,protectedFiles,witness,settings} =
      openState(stateDir,machine,(path,claims)=>{
        const incidents = new Incidents(path('incidents'),machine)
        stores.push(incidents)
        const operations = new Operations(path('operations'),machine)
        stores.push(operations)
        const internal = management(operationId=>{
          if (!operations.status(operationId) && !claims.has(operationId) && !claims.digest(operationId)) return null
          return claims.inspect(operationId,operations).receipt
        },incidents,options.desktopStatus,()=>jobs.schedulerStatus())
        const handlers = new Map([...io,...internal])
        const catalog = new Catalog(path('catalog'),machine,[...handlers.keys()])
        stores.push(catalog)
        for (const tool of handlers.values()) {
          const {id}=tool
          if (catalog.get(id)) continue
          try { catalog.put(catalogSeed(tool)) }
          catch (error) {
            if (error.code!=='STALE_REVISION' || !catalog.get(id)) throw error
          }
        }
        return {incidents,operations,operationsFile:path('operations'),internal,handlers,catalog}
      },options.writeWitnessPath)

    stores.push(witness)
    const {serverTitle,searchLimit,compact:preferredCompact} = settings.current().values
    const compact = options.compact ?? preferredCompact
    const optionsPeer=options.peerMachine
    // Native definitions and aliases share a handler, never another app's endpoint.
    const webContext={getWebEndpoint:()=>settings.config.current().values.endpoint,signal:webRequests.signal}
    function unavailableReason(tool) {
      return tool.id==='web.status'?tool.unavailable?.(webContext):tool.unavailable?.()
    }
    function getPeerId() {
      const status=peer?.status()
      return status?.connected ? status.machine : ''
    }
    function getPeerObservation() {
      const status=peer?.status()
      if (status?.machine) return status
      const expected=optionsPeer || settings.current().values.peerId || enrollment?.current().peer?.machine
      const previous=lastLinkStatus?.()
      if (previous?.machine && (!expected || expected===previous.machine)) return {...previous,connected:false}
      return {machine:expected}
    }

    function sealOutcome(id,digest,value,at,intent) {
      const completedAt=witness.seal(id,digest,value,at)
      // A crash during cleanup leaves an authenticated outcome available to replay.
      if (value.value?.recovered || (createsFile(intent?.handler) && value.value?.created))
        releaseRecoveryProof(intent)
      return completedAt
    }

    async function replay(request) {
      // A simultaneous winner may still be between its two durable commits.
      // Observe only. An absent or uncertain claim never permits another effect.
      for (const wait of [0,5,20,50]) {
        if (wait) await delay(wait)
        const receipt = operations.status(request.operationId)
        if (!receipt) continue
        const {intent,outcome}=witness.inspect(request.operationId,operations)
        const original={...request,revision:receipt.revision}
        check(operations.digest(original)===receipt.digest,'OPERATION_CONFLICT')
        if (receipt.state!=='COMPLETED' && wait!==50) continue
        if (receipt.state!=='COMPLETED') {
          await operations.reconcile(original,()=>{
            let result=outcome
            if (!result) {
              const value=verifyEffect(intent,receipt.digest)
              check(value!==undefined,'OPERATION_UNKNOWN')
              result={value}
            }
            return {verified:true,result}
          }, (value,at)=>sealOutcome(request.operationId,receipt.digest,value,at,intent))
        }
        const prior = operations.replay(request)
        check(prior,'OPERATION_UNKNOWN')
        check(!prior.result.declined,prior.result.declined)
        return prior.result.value
      }
      check(false,'OPERATION_UNKNOWN')
    }

    function verifyEffect(intent,digest) {
      const verify=(value,mac)=>witness.verify(digest,value,mac)
      if (jobTools.has(intent.handler)) return jobs.receipt(digest,verify)
      if (intent.handler.startsWith('catalog.')) return catalog.receipt(digest,verify)
      if (intent.handler.startsWith('file.')) return filePostcondition(intent)
      if (intent.handler==='incident.decide') return incidents.receipt(digest,verify)
    }

    let enrollment
    function trustedEnrollment() {
      check(stores.length,'CLOSED')
      witness.assertWritable()
      if (!enrollment) {
        const {openEnrollment}=createRequire(import.meta.url)('./enrollment.mjs')
        enrollment=openEnrollment(stateDir,machine,assertPresent)
        stores.push(enrollment)
      }
      return enrollment
    }
    let transfers,session
    const normalizePin=pin=>pin.replaceAll(':','').toLowerCase()
    function transferLedger(){
      if(!transfers){
        const {Transfers}=createRequire(import.meta.url)('./transfer.mjs')
        transfers=witness.openTransferStore(file=>new Transfers(file,machine,{
          protectedPath,witness:()=>{witness.assertWritable();return true},
          // No path-only fallback. Only a verified, handle-bound provider may read a source.
          assertPresent:()=>check(false,'PROTECTED_STATE')
        }))
        stores.push(transfers)
      }
      return transfers
    }
    function reconcile(){
      const trusted=trustedEnrollment()
      const {local,peer:target}=trusted.current()
      if(!target)return false
      const store=transferLedger()
      return trusted.whileCurrent(local.pin,target.pin,()=>
        witness.reconcileTransfers(store,normalizePin(local.pin),normalizePin(target.pin)))
    }
    if(witness.hasTransfers())reconcile()
    function enroll(local,remote,previous){
      const trusted=trustedEnrollment()
      const result=trusted.enroll(local,remote,previous,(localPin,peerPin)=>{
        const store=transferLedger()
        const next={localPin:normalizePin(localPin),peerPin:normalizePin(peerPin)}
        witness.prepareReplacement(store,next.localPin,next.peerPin)
        store.holdStaleEnrollment(next)
      })
      candidate?.close()
      peer?.close()
      if(witness.hasTransfers())check(reconcile(),'RECONCILIATION_REQUIRED')
      return result
    }
    function attachPeer(options) {
      check(stores.length,'CLOSED')
      assertPresent()
      check(record(options) && Reflect.ownKeys(options).every(key=>
        ['input','output','intervalMs','credential'].includes(key)),'INVALID_CONFIG')
      const {input,output,intervalMs} = options
      // Stdio alone needs no peer transport. Load it only for a supplied stream pair.
      const {startLink} = createRequire(import.meta.url)('./link.mjs')
      const {securePeer}=createRequire(import.meta.url)('./enrollment.mjs')
      const preference=settings.current().values.peerId
      check(!preference || !optionsPeer || preference===optionsPeer,'PEER_MISMATCH')
      candidate?.close()
      if(witness.hasTransfers())check(reconcile(),'RECONCILIATION_REQUIRED')
      const pending = securePeer({input,output,credential:options.credential,enrollment:trustedEnrollment(),
        expected:optionsPeer || preference,begin:(stream,target,guard,commit,onClose,pins)=>{
        guard()
        check(candidate===pending,'STALE_ENROLLMENT')
        check(reconcile(),'RECONCILIATION_REQUIRED')
        const localPin=normalizePin(pins.localPin),peerPin=normalizePin(pins.peerPin)
        const {peerTransfer}=createRequire(import.meta.url)('./peer-transfer.mjs')
        const transfer=peerTransfer({machine,peer:target,localPin,peerPin,ledger:transferLedger(),
          owner:localOwner,wake:()=>active.wake(),
          guarded:fn=>{guard();return commit(()=>witness.transferAction(localPin,peerPin,fn))},
          readSource:()=>check(false,'PROTECTED_STATE')})
        const active=startLink({
          machine,peer:target,input:stream,output:stream,intervalMs,transfer,
          onClose:()=>{transfer.close();if(session===transfer)session=undefined;onClose()},
          health:()=>{ guard(); return {machine,state:incidents.current().state} },
          snapshot:()=>{ guard(); return catalog.exportChanges() },
          merge:packet=>commit(()=>{
            witness.assertWritable()
            verifyCatalog(packet,handlers,internal)
            return catalog.merge(packet)
          })
        })
        peer?.close()
        session=transfer
        peer=pending
        candidate=undefined
        lastLinkStatus=active.status
        return active
      }})
      candidate=pending
      return pending
    }

    function implementation(row) {
      if (row===importRow) return importTool
      if (row[localJob]) return jobTools.get(row.handler)
      const handler = handlers.get(row.handler)
      check(handler && (row.id===row.handler ||
        (!internal.has(row.id) && !internal.has(row.handler))),'INVALID_DEFINITION')
      return handler
    }
    function match(row) {
      return {ref:'host.'+row.id,target:machine,title:row.title,description:row.description,
        revision:row.revision,readOnly:implementation(row).readOnly}
    }
    function assertAvailable() {
      check(stores.length && !shutdown,'CLOSED')
      assertPresent()
    }
    function eligible(id,revision) {
      const stored=catalog.get(id)
      const row=stored ?? (id===importRow.id?importRow:jobName.test(id)?jobRows(catalog).find(row=>row.id===id):null)
      if (revision!==undefined) check(row?.revision===revision,'STALE_REVISION')
      check(row && !row.deleted,'TOOL_NOT_FOUND')
      check(!row.conflict,'CONFLICT')
      check(row.enabled,'TOOL_DISABLED')
      return row
    }
    function checkToolArgs(tool,args) {
      validate(args,tool.inputSchema)
      if (createsFile(tool.id)) checkCreateName(args.path)
      if (internal.has(tool.id) && tool.id.startsWith('catalog.') && args.id)
        checkEditable(args.id)
      if (args.path && isAbsolute(args.path)) check(!protectedPath(args.path),'PROTECTED_STATE')
    }
    async function invokeRead(tool,args,fitsResponse) {
      check(tool.readOnly,'READ_ONLY_REQUIRED')
      checkToolArgs(tool,args)
      if (tool.id==='job.status') return {...jobs.status(args.jobId,localOwner),controls:jobControls()}
      const context=tool.id==='web.status'?webContext:{protectedPath,fitsResponse}
      const result=await tool.invoke(args,internal.has(tool.id)?catalog:context)
      return tool.id==='system.info'?{...result,machine}:result
    }
    const protectedIds=new Set(internal.keys())
    function checkEditable(id) {
      // A pre-existing tool or tombstone keeps its catalog ID. The shortcut is
      // local and stays outside the graph exchanged with other installations.
      check(!protectedIds.has(id) && (id!==importRow.id || catalog.get(id)),'PROTECTED_TOOL')
      if (jobName.test(id) && !catalog.get(id))
        check(!jobRows(catalog).some(row=>row.id===id),'PROTECTED_TOOL')
    }
    function jobControls() {
      return Object.fromEntries(jobRows(catalog).map(({id,handler})=>[handler.slice(4),'host.'+id]))
    }
    function jobTarget(id,revision) {
      const row=eligible(id,revision)
      const tool=implementation(row)
      check(tool.id==='file.hash' && tool.readOnly && isDeepStrictEqual(row.inputSchema,tool.inputSchema),'JOB_UNSUPPORTED')
      return tool
    }
    function submitJob({ref,expectedRevision,args}) {
      const {id,target}=resolveTarget(machine,ref,getPeerId())
      check(target===machine,'TARGET_MISMATCH')
      const tool=jobTarget(id,expectedRevision)
      checkToolArgs(tool,args)
      return jobs.submit({owner:localOwner,target,tool:id,revision:expectedRevision,handler:tool.id,args})
    }
    function queueJobControl(write) {
      check(pendingJobControls<jobControlLimit,'JOB_CONTROL_BUSY')
      pendingJobControls++
      const current=jobControlTail.then(write).finally(()=>{pendingJobControls--})
      jobControlTail=current.then(()=>{},()=>{})
      return current
    }
    const toolbox={
      handlers() {
        assertAvailable()
        return [...io.values()].map(({id,title,readOnly,inputSchema})=>
          ({id,title,readOnly,inputSchema:structuredClone(inputSchema)}))
      },
      inspect(args) {
        assertAvailable()
        validate(args,shape({id,revision:expectedRevision,offset,limit},['id']))
        const {id:toolId,revision,...page}=args
        checkEditable(toolId)
        const current=catalog.get(toolId)
        check(current,'TOOL_NOT_FOUND')
        const selected=revision===undefined?current:catalog.inspect(toolId,revision)
        check(selected,'REVISION_NOT_FOUND')
        const {items:revisions,nextOffset}=catalog.history(toolId,page)
        return {current,selected,revisions,branches:catalog.branches(toolId),nextOffset}
      },
      diff(args) {
        assertAvailable()
        validate(args,shape({id,beforeRevision:expectedRevision,afterRevision:expectedRevision,
          definition:shape(definition,required)},[]))
        const {id:toolId=args.definition?.id,beforeRevision=null,afterRevision,definition:draft}=args
        check(toolId && (draft?afterRevision===undefined && draft.id===toolId:beforeRevision && afterRevision))
        checkEditable(toolId)
        return catalog.diff(toolId,beforeRevision,draft?bindDefinition(draft):afterRevision)
      },
      async test(args) {
        assertAvailable()
        validate(args,shape({id,expectedRevision,args:{type:'object'}},['id','expectedRevision']))
        checkEditable(args.id)
        const row=eligible(args.id,args.expectedRevision)
        const tool=implementation(row)
        check(isDeepStrictEqual(row.inputSchema,tool.inputSchema),'INVALID_DEFINITION')
        return {result:await invokeRead(tool,args.args??{})}
      },
      export() {
        assertAvailable()
        return catalog.editorManifest(protectedIds)
      },
      previewImport(args) {
        assertAvailable()
        validate(args,shape({manifest}))
        return catalog.previewEditorManifest(args.manifest,protectedIds)
      }
    }
    async function dispatch(name,params,{fitsResponse}={}) {
      assertAvailable()
      if (name==='capabilities.search') {
        const offsetLimit = {type:'integer',minimum:0,maximum:50}
        validate(params,shape({query:{...string,maxLength:1024,pattern:'\\S'},limit,offset:offsetLimit},['query']))
        const {query,limit:windowSize=searchLimit,offset=0} = params
        check(offset<=windowSize)
        const unavailable=tools.filter(unavailableReason).map(tool=>tool.id)
        const rows = offset===windowSize ? [] : catalog.search(query,windowSize,unavailable)
        if (offset<windowSize && rows.length<windowSize)
          rows.push(...localRows(catalog).filter(row=>matchesLocal(row,query)).slice(0,windowSize-rows.length))
        const fetchMatches=rows.slice(offset)
        const result = {machine,matches:fetchMatches.map(match)}
        if (!fitsResponse) return result
        return boundedList(result,'matches',offset,fitsResponse,
          ({ref,target,revision,readOnly})=>({ref,target,revision,readOnly,detailsOmitted:true}))
      }
      if(!compact && name==='capabilities.run' && params?.ref==='remote.file.transfer'){
        const {transferRequest}=createRequire(import.meta.url)('./peer-transfer.mjs')
        transferRequest(params,machine,getPeerId())
        check(session,'PEER_UNAVAILABLE')
        return session.start(params)
      }
      const mode = modeFor(compact,name,params)
      const {target,id} = resolveTarget(machine,params.ref,getPeerId())
      if (mode==='run') check(target===params.target,'TARGET_MISMATCH')
      if (target!==machine) {
        const status = peer?.status()
        check(status?.connected && status.machine===target && status.state,'PEER_UNAVAILABLE')
        check(id==='mcp.heart' && mode!=='run','PEER_CAPABILITY_UNAVAILABLE')
        if (mode==='describe') return {...match(catalog.get(id)),target,ref:params.ref,handler:id,
          description:'Latest peer heartbeat received on the active link.',tags:[],inputSchema:shape({})}
        validate(params.args??{},shape({}))
        const {state,lastSeen,connected,synced} = status
        return {machine:target,state,lastSeen,connected,synced}
      }
      const args = params.args??{}
      const request = {operationId:params.operationId,owner:localOwner,target,tool:id,args}
      if (mode==='run' && (operations.status(request.operationId) || witness.digest(request.operationId) || witness.has(request.operationId)))
        return replay(request)
      const row=eligible(id)
      const tool = implementation(row)
      const jobControl=!!row[localJob]
      if (!jobControl && jobName.test(id) && (Object.hasOwn(args,'jobId') || Object.hasOwn(args,'ref')))
        check(false,'JOB_ALIAS_CHANGED')
      const taggedImport=tool.id==='catalog.edit' && Object.hasOwn(args,'action')
      const importing=row===importRow || taggedImport
      const managementWrite=importing || internal.has(id)
      const invoke = (input,context) => {
        if (jobControl) check(!catalog.get(id),'JOB_ALIAS_CHANGED')
        if (tool.id==='job.submit') return submitJob(input)
        if (tool.id==='job.cancel') return jobs.cancel(input.jobId,localOwner)
        if (importing) return catalog.applyEditorManifest(input.manifest,input.expectedRevision,protectedIds)
        return tool.invoke(input,internal.has(id)?catalog:context)
      }
      if (mode==='describe') return {...match(row),handler:row.handler,tags:row.tags??[],...readiness(unavailableReason(tool)),
        ...(jobControl && {controls:jobControls()}),
        ...(tool.id==='catalog.edit' && {description:row.description+' Also apply reviewed manifest enablement.'}),
        inputSchema:structuredClone(tool.id==='catalog.edit'?
          {type:'object',oneOf:[tool.inputSchema,taggedImportInput]}:tool.inputSchema)}
      if (mode==='read') {
        const result=await invokeRead(tool,args,fitsResponse)
        if (fitsResponse && id==='catalog.list') {
          return boundedList(result,'items',args.offset??0,fitsResponse,
            ({id,revision,enabled,conflict,deleted})=>({id,revision,enabled,conflict,deleted,detailsOmitted:true}))
        }
        if (fitsResponse && tool.id==='file.read') return boundedFile(result,fitsResponse)
        return result
      }
      check(!tool.readOnly,'WRITE_REQUIRED')
      if (taggedImport) validate(args,taggedImportInput)
      else checkToolArgs(tool,args)
      async function write() {
        const claim = {...request,revision:row.revision}
        const digest=operations.digest(claim)
        const createdAt=witness.reserve(claim,tool.id,operations,()=>filePrecondition(tool.id,args))
        if (!createdAt) return replay(request)
        let recoveryIntent
        const outcome = await operations.execute(claim,async input=>{
          try {
            const value=await witness.dispatch(request.operationId,operations,intent=>{
              if (input.path && isAbsolute(input.path)) check(!protectedPath(input.path),'PROTECTED_STATE')
              const provider=jobControl?jobs:tool.id.startsWith('catalog.')?catalog:tool.id==='incident.decide'?incidents:null
              if (intent.handler==='file.recover' || createsFile(intent.handler)) recoveryIntent=intent
              const apply=()=>invoke(input,intent.handler==='file.assemble_binary'?{...intent,protectedPath}:intent)
              return provider?provider.withClaim(digest,result=>witness.sign(digest,result),apply):apply()
            })
            return {value}
          }
          catch (error) {
            if (!(error instanceof FileGuardRefusal) && !(managementWrite && managementRefusals.has(error.code)) &&
              !(jobControl && jobRefusals.has(error.code))) throw error
            return {declined:error.code}
          }
        },(value,at)=>sealOutcome(request.operationId,digest,value,at,recoveryIntent),createdAt)
        check(!outcome.declined,outcome.declined)
        return outcome.value
      }
      return jobControl?queueJobControl(write):write()
    }
    jobs=new Jobs(operationsFile,machine,{protectedFiles,assertPresent,authorize:({tool,revision})=>jobTarget(tool,revision)})
    if (options.startJobs!==false) {
      try { jobs.start() }
      catch (error) { if (!(error instanceof JobSchedulerFault)) throw error }
    }
    return {
      dispatch,attachPeer,settings,toolbox,close,fenceWriter:()=>witness.fence(operations),
      register:local=>trustedEnrollment().register(local),
      enroll,
      handle:createProtocol({machine,compact,dispatch,title:serverTitle,searchLimit,getPeerId,getPeerObservation})
    }
  } catch (error) {
    close()
    throw error
  }
}
