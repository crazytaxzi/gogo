import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { isIP } from 'node:net'
import { DatabaseSync } from 'node:sqlite'

// Routing keys are stable installation identifiers. Human labels never select targets.
export function validId(value) {
  return typeof value==='string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value) &&
    !/^(host|remote)$/i.test(value)
}
export function validPeer(machine,peer) {
  return validId(machine) && validId(peer) && machine.toLowerCase()!==peer.toLowerCase()
}
function check(ok,code='INVALID_INPUT') {
  if (!ok) throw Object.assign(new Error(code),{code})
}
function label(value) {
  check(typeof value==='string' && value.isWellFormed() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))
  const result = value.normalize('NFC').trim()
  check(result.length>0 && result.length<=64 && /[^\p{M}\s]/u.test(result))
  return result
}
const defaults = machine=>({
  version:1,localName:machine,peerName:machine.toLowerCase()==='peer'?'Other node':'Peer',
  peerId:'',serverTitle:machine,localSide:'left',compact:false,searchLimit:3
})

function validate(machine,values) {
  const keys = Object.keys(defaults(machine))
  check(values && Object.getPrototypeOf(values)===Object.prototype &&
    Object.keys(values).length===keys.length && keys.every(key=>Object.hasOwn(values,key)))
  const {version,peerId,localSide,compact,searchLimit} = values
  check(version===1 && (peerId==='' || validPeer(machine,peerId)) &&
    ['left','right'].includes(localSide) && typeof compact==='boolean' &&
    Number.isInteger(searchLimit) && searchLimit>=1 && searchLimit<=50)
  const localName = label(values.localName), peerName = label(values.peerName)
  const fold = text=>text.normalize('NFKC').toUpperCase()
  check(fold(localName)!==fold(peerName) && fold(peerName)!==fold(machine) &&
    (!peerId || fold(localName)!==fold(peerId)))
  return {version,localName,peerName,peerId,serverTitle:label(values.serverTitle),localSide,compact,searchLimit}
}

const recoveryText = new Map([
  ['inspect-status','Open the local Control Center and identify the affected layer, observation age, and last saved state.'],
  ['verify-local-service','Verify local service health independently of the public MCP route. Check the supervisor and confirm ownership before any restart.'],
  ['verify-provider-route','Check the configured route and its authenticated physical destination through the authorized provider.'],
  ['verify-peer','Check the local peer observation and confirm the enrolled peer identity before requesting peer recovery.'],
  ['confirm-recovery','Confirm fresh healthy observations and review the recorded incident outcome before closing the case.']
])
const titles = new Map([
  ['inspect-status','Inspect status'],
  ['verify-local-service','Verify local service'],
  ['verify-provider-route','Verify provider route'],
  ['verify-peer','Verify peer'],
  ['confirm-recovery','Confirm recovery']
])
const defaultSteps = [...recoveryText.keys()]
const profileKeys = ['localSide','compact','searchLimit']
const connectionKeys = ['peerId','endpoint','providerRefs']
const restartKeys = ['serverTitle','compact','searchLimit']

function exact(value,keys) {
  return value && Object.getPrototypeOf(value)===Object.prototype &&
    Reflect.ownKeys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key))
}

function legacy(machine,values) {
  return {...Object.fromEntries(Object.keys(defaults(machine)).map(key=>[key,values[key]])),version:1}
}

function recovery(steps) {
  check(Array.isArray(steps) && steps.length>0 && steps.length<=defaultSteps.length &&
    new Set(steps).size===steps.length && [...steps].every(step=>recoveryText.has(step)))
  return {steps:[...steps]}
}

function procedure(value) {
  const markdown = '# MCP Recovery\n\nProcedure schema 1.\n\n'+value.steps.map((step,index)=>
    (index+1)+'. **'+titles.get(step)+'.** '+recoveryText.get(step)).join('\n')+'\n'
  return {digest:createHash('sha256').update(markdown).digest('hex'),markdown}
}

function reference(value) {
  check(typeof value==='string' && (value==='' || /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.exec(value)?.[0]===value))
  return value
}

function endpoint(value) {
  check(typeof value==='string' && value.length<=512)
  if (value==='') return value
  const match = /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?(\/(?:[a-z0-9._~-]+\/)*[a-z0-9._~-]*)?$/i.exec(value)
  check(match?.[0]===value && !match[1]?.split('/').some(segment=>segment==='.' || segment==='..'))
  const parsed = URL.parse(value)
  check(parsed && !isIP(parsed.hostname) &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/i.test(parsed.hostname))
  return parsed.href
}

function defaultConfig(machine) {
  return {...defaults(machine),version:2,endpoint:'',providerRefs:{tunnel:'',oauth:''},
    recovery:recovery(defaultSteps)}
}

function validateConfig(machine,values) {
  check(exact(values,Object.keys(defaultConfig(machine))) && values.version===2)
  check(exact(values.providerRefs,['tunnel','oauth']) && exact(values.recovery,['steps']))
  const route = endpoint(values.endpoint)
  const providerRefs = {tunnel:reference(values.providerRefs.tunnel),oauth:reference(values.providerRefs.oauth)}
  check(route || (!providerRefs.tunnel && !providerRefs.oauth))
  return {...validate(machine,legacy(machine,values)),version:2,endpoint:route,providerRefs,
    recovery:recovery(values.recovery.steps)}
}

function decode(machine,profile) {
  const input = JSON.parse(profile)
  if (input?.version===1) return {...defaultConfig(machine),...validate(machine,input),version:2}
  return validateConfig(machine,input)
}

// The journal snapshots the currently reviewed procedure at the opening observation.
// A journal created before enrollment gets the built-in procedure.
export function pinRecovery(marker,machine,installed) {
  const stat=marker && lstatSync(marker,{throwIfNoEntry:false})
  if (!stat) {
    check(!installed,'STATE_DISCONTINUITY')
    return procedure(recovery(defaultSteps))
  }
  check(stat.isFile() && stat.nlink===1,'UNSAFE_STATE')
  const db=new DatabaseSync(marker,{readOnly:true,timeout:5000})
  try {
    const row=db.prepare('SELECT profile FROM preferences WHERE id=1').get()
    check(row,'STATE_DISCONTINUITY')
    return procedure(decode(machine,row.profile).recovery)
  } finally { db.close() }
}

const same = (left,right)=>JSON.stringify(left)===JSON.stringify(right)

function present({revision,values,previous}) {
  const notices = []
  if (previous && connectionKeys.some(key=>!same(values[key],previous[key])))
    notices.push('Connection settings changed. Reconnect and verify the destination before resuming remote work.')
  if (previous && restartKeys.some(key=>values[key]!==previous[key]))
    notices.push('Restart the MCP process and reconnect clients to load the changed server preferences.')
  if (values.endpoint)
    notices.push('Provider setup is saved. Verify credential bindings and the authenticated destination before using the route.')
  return {revision,values,previous,notices,documents:{
    'MCP-Startup.json':JSON.stringify(values,null,2)+'\n',
    'MCP-Recovery.md':procedure(values.recovery).markdown
  }}
}

// Production opens settings inside the installation transaction. The conditional
// update commits the current and previous validated profiles in one SQLite statement.
export function openSettings(db,machine,assertPresent) {
  db.exec('CREATE TABLE IF NOT EXISTS preferences (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, profile TEXT NOT NULL, previous TEXT) STRICT')
  db.prepare('INSERT OR IGNORE INTO preferences(id,revision,profile) VALUES(1,0,?)').run(JSON.stringify(defaultConfig(machine)))
  const read = db.prepare('SELECT revision,profile,previous FROM preferences WHERE id=1')
  const write = db.prepare('UPDATE preferences SET revision=revision+1, previous=profile, profile=? WHERE id=1 AND revision=? RETURNING revision')
  const original = read.get()
  const normalized = JSON.stringify(decode(machine,original.profile))
  const previous = original.previous && JSON.stringify(decode(machine,original.previous))
  if (original.profile!==normalized || original.previous!==previous)
    db.prepare('UPDATE preferences SET profile=?,previous=? WHERE id=1 AND revision=?').run(normalized,previous,original.revision)

  function current() {
    assertPresent()
    const {revision,profile,previous} = read.get()
    return {revision,values:decode(machine,profile),previous:previous && decode(machine,previous)}
  }

  function atRevision(input,keys) {
    check(exact(input,['revision',...keys]) && Number.isSafeInteger(input.revision) && input.revision>=0)
    const state = current()
    check(state.revision===input.revision,'STALE_REVISION')
    return state
  }

  function commit(state,values) {

    const row = write.get(JSON.stringify(values),state.revision)
    check(row,'STALE_REVISION')
    return {revision:row.revision,values,previous:state.values}
  }

  function draft(input) {
    const portable = input && Object.hasOwn(input,'document')
    const state = atRevision(input,[portable?'document':'values','reviewRecovery'])
    check(typeof input.reviewRecovery==='boolean')
    if (!portable) return {state,values:validateConfig(machine,input.values)}
    const {document} = input
    check(exact(document,['version','profile','recovery']) && document.version===2 &&
      exact(document.profile,profileKeys))
    const values = validateConfig(machine,{...state.values,...document.profile,recovery:document.recovery})
    return {state,values}
  }

  function saveConfig(input) {
    const {state,values} = draft(input)
    check(input.reviewRecovery || same(state.values.recovery,values.recovery),'REVIEW_REQUIRED')
    return present(same(state.values,values) ? state : commit(state,values))
  }

  return {
    current() {
      const state = current()
      return {...state,values:legacy(machine,state.values),previous:state.previous && legacy(machine,state.previous)}
    },
    save(input) {
      const state = atRevision(input,['values'])
      const values = validateConfig(machine,{...state.values,...validate(machine,input.values),version:2})
      const result = commit(state,values)
      return {revision:result.revision,values:legacy(machine,result.values)}
    },
    config:{
      current:()=>present(current()),
      preview(input) {
        const {state,values} = draft(input)
        return present({revision:state.revision,values,previous:state.values})
      },
      save(input) {
        check(input && Object.hasOwn(input,'values'))
        return saveConfig(input)
      },
      import(input) {
        check(input && Object.hasOwn(input,'document'))
        return saveConfig(input)
      },
      restore(input) {
        const state = atRevision(input,[])
        check(state.previous,'NO_LAST_GOOD')
        return present(commit(state,state.previous))
      },
      export() {
        const {values} = current()
        return {version:2,profile:Object.fromEntries(profileKeys.map(key=>[key,values[key]])),recovery:values.recovery}
      }
    }
  }
}
