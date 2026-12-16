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

// The installation DB already participates in state protection and startup transactions.
// One conditional update preserves the last good profile and rejects stale console edits.
export function openSettings(db,machine,assertPresent) {
  db.exec('CREATE TABLE IF NOT EXISTS preferences (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, profile TEXT NOT NULL, previous TEXT) STRICT')
  db.prepare('INSERT OR IGNORE INTO preferences(id,revision,profile) VALUES(1,0,?)').run(JSON.stringify(defaults(machine)))
  const read = db.prepare('SELECT revision,profile,previous FROM preferences WHERE id=1')
  const write = db.prepare('UPDATE preferences SET revision=revision+1, previous=profile, profile=? WHERE id=1 AND revision=? RETURNING revision')
  function current() {
    assertPresent()
    const {revision,profile,previous} = read.get()
    return {revision,values:validate(machine,JSON.parse(profile)),previous:previous && validate(machine,JSON.parse(previous))}
  }
  function save(input) {
    assertPresent()
    check(input && Object.keys(input).length===2 && Object.hasOwn(input,'values') &&
      Number.isSafeInteger(input.revision) && input.revision>=0)
    const values = validate(machine,input.values)
    const row = write.get(JSON.stringify(values),input.revision)
    check(row,'STALE_REVISION')
    return {revision:row.revision,values}
  }
  return {current,save}
}
