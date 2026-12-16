import { isAbsolute } from 'node:path'
import { openState } from './continuity.mjs'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createRequire } from 'node:module'
import { Catalog } from './catalog.mjs'
import { Incidents } from './incidents.mjs'
import { Operations, resolveTarget } from './operations.mjs'
import { validId, validPeer } from './settings.mjs'
import { createProtocol } from './protocol.mjs'
import { tools, filePrecondition, filePostcondition } from './tools.mjs'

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
const io = new Map(tools.map(tool=>[tool.id,tool]))
const id = {...string,maxLength:160,pattern:'^(?!(?:remote|host)\\.)[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)*$'}
const expectedRevision = {...string,pattern:'^[a-f0-9]{64}$'}
const definition = {id,title:{...string,maxLength:256},description:{...string,maxLength:8192},
  handler:{type:'string',enum:[...io.keys()]}, tags:{type:'array',items:{...string,maxLength:80},maxItems:64}}
const required = ['id','title','description','handler']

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

function management(verifiedStatus,incidents,desktopStatus) {
  const entries = new Map()
  function add(id,title,description,readOnly,inputSchema,invoke) {
    entries.set(id,{id,title,description,handler:id,readOnly,inputSchema,invoke})
  }
  add('mcp.heart','Service health','Read the latest local supervisor observation and incident.',true,
    shape({}),async()=>({desktop:await desktopObservation(desktopStatus),...incidents.current()}))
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
    shape({offset:{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER},limit},[]),
    ({offset=0,limit=20},catalog)=>{
      const rows = catalog.list()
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
    return catalog.put({...fields,inputSchema:io.get(fields.handler).inputSchema},expectedRevision)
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
const refusals = new Set(['STALE_DECISION','INVALID_DECISION','STALE_REVISION','INVALID_DEFINITION',
  'INVALID_CHOICE','NO_CONFLICT','NO_CHANGE','VERIFY_FAILED_RESTORED','CONFLICT','DELETED','INVALID_INPUT','HASH_MISMATCH','UNSAFE_PATH','UNSAFE_TARGET','FILE_TOO_LARGE'])

// All catalog snapshots contain the initial built-ins, even after edits and deletion.
// Treat every history as untrusted, including earlier versions of deleted entries.
function verifyCatalog(packet,handlers,internal) {
  check(Array.isArray(packet?.changes),'INVALID_IMPORT')
  const missing = new Set(handlers.keys())
  for (const change of packet.changes) {
    const entry = change?.definition
    check(record(entry) && typeof entry.id==='string' && !/^(host|remote)\./.test(entry.id),
      'INVALID_IMPORT')
    const local = handlers.get(entry.handler)
    check(local && isDeepStrictEqual(entry.inputSchema,local.inputSchema),'INVALID_IMPORT')
    const seed = handlers.get(entry.id)
    if (seed && change.parents?.length===0) {
      const {id,title,description,handler,inputSchema} = seed
      check(missing.delete(id) && isDeepStrictEqual(entry,{id,title,description,handler,inputSchema}),
        'INVALID_IMPORT')
    } else {
      check(!internal.has(entry.id) && !internal.has(entry.handler),'INVALID_IMPORT')
    }
  }
  check(missing.size===0,'INVALID_IMPORT')
}

export function createApp(options) {
  check(record(options) && Reflect.ownKeys(options).every(key=>
    ['machine','stateDir','compact','desktopStatus','peerMachine','writeWitnessPath'].includes(key)),'INVALID_CONFIG')
  check(options.desktopStatus===undefined || typeof options.desktopStatus==='function','INVALID_CONFIG')
  const {machine,stateDir} = options
  check(validId(machine) && (options.compact===undefined || typeof options.compact==='boolean') &&
    (options.peerMachine===undefined || validPeer(machine,options.peerMachine)) &&
    typeof stateDir==='string' && isAbsolute(stateDir) && !stateDir.includes('\0'),'INVALID_CONFIG')
  const stores = []
  let peer,candidate
  function close() {
    candidate?.close()
    peer?.close()
    while (stores.length) stores.pop().close()
  }
  try {
    const {incidents,operations,internal,handlers,catalog,assertPresent,protectedPath,witness,settings} =
      openState(stateDir,machine,(path,claims)=>{
        const incidents = new Incidents(path('incidents'),machine)
        stores.push(incidents)
        const operations = new Operations(path('operations'),machine)
        stores.push(operations)
        const internal = management(operationId=>{
          if (!operations.status(operationId) && !claims.has(operationId) && !claims.digest(operationId)) return null
          return claims.inspect(operationId,operations).receipt
        },incidents,options.desktopStatus)
        const handlers = new Map([...io,...internal])
        const catalog = new Catalog(path('catalog'),machine,[...handlers.keys()])
        stores.push(catalog)
        for (const {id,title,description,handler,inputSchema} of handlers.values()) {
          if (catalog.get(id)) continue
          try { catalog.put({id,title,description,handler,inputSchema}) }
          catch (error) {
            if (error.code!=='STALE_REVISION' || !catalog.get(id)) throw error
          }
        }
        return {incidents,operations,internal,handlers,catalog}
      },options.writeWitnessPath)

    stores.push(witness)
    const {serverTitle,searchLimit,compact:preferredCompact} = settings.current().values
    const compact = options.compact ?? preferredCompact
    const optionsPeer=options.peerMachine
    function getPeerId() {
      const status=peer?.status()
      return status?.connected ? status.machine : ''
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
          }, (value,at)=>witness.seal(request.operationId,receipt.digest,value,at))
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
      if (intent.handler.startsWith('catalog.')) return catalog.receipt(digest,verify)
      if (intent.handler.startsWith('file.')) return filePostcondition(intent)
      if (intent.handler==='incident.decide') return incidents.receipt(digest,verify)
    }

    let enrollment
    function trustedEnrollment() {
      check(stores.length,'CLOSED')
      if (!enrollment) {
        const {openEnrollment}=createRequire(import.meta.url)('./enrollment.mjs')
        enrollment=openEnrollment(stateDir,machine,assertPresent)
        stores.push(enrollment)
      }
      return enrollment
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
      const pending = securePeer({input,output,credential:options.credential,enrollment:trustedEnrollment(),
        expected:optionsPeer || preference,begin:(stream,target,guard,commit,onClose)=>{
        guard()
        check(candidate===pending,'STALE_ENROLLMENT')
        const active=startLink({
          machine,peer:target,input:stream,output:stream,intervalMs,onClose,
          health:()=>{ guard(); return {machine,state:incidents.current().state} },
          snapshot:()=>{ guard(); return catalog.exportChanges() },
          merge:packet=>commit(()=>{
            verifyCatalog(packet,handlers,internal)
            return catalog.merge(packet)
          })
        })
        peer?.close()
        peer=pending
        candidate=undefined
        return active
      }})
      candidate=pending
      return pending
    }

    function implementation(row) {
      const handler = handlers.get(row.handler)
      check(handler && (row.id===row.handler ||
        (!internal.has(row.id) && !internal.has(row.handler))),'INVALID_DEFINITION')
      return handler
    }
    function match(row) {
      return {ref:'host.'+row.id,target:machine,title:row.title,description:row.description,
        revision:row.revision,readOnly:implementation(row).readOnly}
    }
    async function dispatch(name,params) {
      check(stores.length,'CLOSED')
      assertPresent()
      if (name==='capabilities.search') {
        validate(params,shape({query:{...string,maxLength:1024,pattern:'\\S'},limit},['query']))
        return {machine,matches:catalog.search(params.query,params.limit??searchLimit).map(match)}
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
      const request = {operationId:params.operationId,owner:'local-owner',target,tool:id,args}
      if (mode==='run' && (operations.status(request.operationId) || witness.digest(request.operationId) || witness.has(request.operationId)))
        return replay(request)
      const row = catalog.get(id)
      check(row && !row.deleted,'TOOL_NOT_FOUND')
      check(!row.conflict,'CONFLICT')
      check(row.enabled,'TOOL_DISABLED')
      const tool = implementation(row)
      const invoke = (input,context) => internal.has(id)?tool.invoke(input,catalog):tool.invoke(input,context)
      if (mode==='describe') return {...match(row),handler:row.handler,tags:row.tags??[],
        inputSchema:structuredClone(tool.inputSchema)}
      check(mode==='read'?tool.readOnly:!tool.readOnly,mode==='read'?'READ_ONLY_REQUIRED':'WRITE_REQUIRED')
      validate(args,tool.inputSchema)
      if (internal.has(id) && id.startsWith('catalog.') && args.id)
        check(!internal.has(args.id),'PROTECTED_TOOL')
      if (args.path && isAbsolute(args.path)) check(!protectedPath(args.path),'PROTECTED_STATE')
      if (mode==='read') {
        const result = await invoke(args)
        return tool.id==='system.info'?{...result,machine}:result
      }
      const claim = {...request,revision:row.revision}
      const digest=operations.digest(claim)
      const createdAt=witness.reserve(claim,tool.id,operations,()=>filePrecondition(tool.id,args))
      if (!createdAt) return replay(request)
      const outcome = await operations.execute(claim,async input=>{
        try {
          const value=await witness.dispatch(request.operationId,operations,intent=>{
            if (input.path && isAbsolute(input.path)) check(!protectedPath(input.path),'PROTECTED_STATE')
            const provider=tool.id.startsWith('catalog.')?catalog:tool.id==='incident.decide'?incidents:null
            const apply=()=>invoke(input,intent)
            return provider?provider.withClaim(digest,result=>witness.sign(digest,result),apply):apply()
          })
          return {value}
        }
        catch (error) {
          if (!refusals.has(error.code)) throw error
          return {declined:error.code}
        }
      },(value,at)=>witness.seal(request.operationId,digest,value,at),createdAt)
      check(!outcome.declined,outcome.declined)
      return outcome.value
    }
    return {
      dispatch,attachPeer,settings,close,fenceWriter:()=>witness.fence(operations),
      register:local=>trustedEnrollment().register(local),
      enroll:(local,remote,previous)=>trustedEnrollment().enroll(local,remote,previous),
      handle:createProtocol({machine,compact,dispatch,title:serverTitle,searchLimit,getPeerId})
    }
  } catch (error) {
    close()
    throw error
  }
}
