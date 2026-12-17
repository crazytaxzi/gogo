import { X509Certificate } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { connect, createServer } from 'node:tls'
import { validId, validPeer } from './settings.mjs'

function requireValue(ok, code='INVALID_ENROLLMENT') {
  if (!ok) throw Object.assign(new Error(code),{code})
}

function member(value) {
  requireValue(value && Object.keys(value).length===3 && value.role==='twin' &&
    validId(value.machine) && typeof value.cert==='string' && value.cert.length<=16384)
  const cert = new X509Certificate(value.cert)
  requireValue(cert.checkIssued(cert) && cert.verify(cert.publicKey))
  requireValue(Date.parse(cert.validFrom)<=Date.now() && Date.now()<Date.parse(cert.validTo))
  return {machine:value.machine,cert:cert.toString(),pin:cert.fingerprint256,
    key:cert.publicKey.export({type:'spki',format:'der'}).toString('base64')}
}

// The caller opens the verified continuity store before accessing this local-only interface.
export function openEnrollment(stateDir,machine,assertPresent) {
  assertPresent()
  const db=new DatabaseSync(join(stateDir,'continuity.sqlite'),{timeout:5000})
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS enrolled_members (
      slot TEXT NOT NULL CHECK(slot IN ('local','peer')), machine TEXT NOT NULL COLLATE NOCASE UNIQUE,
      cert TEXT NOT NULL, pin TEXT NOT NULL UNIQUE, key TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS active_members ON enrolled_members(slot) WHERE active=1`)
  } catch (error) { db.close(); throw error }
  const find=db.prepare('SELECT machine,cert,pin,key FROM enrolled_members WHERE slot=? AND active=1')
  const add=db.prepare('INSERT INTO enrolled_members(slot,machine,cert,pin,key) VALUES(?,?,?,?,?)')
  function current() {
    assertPresent()
    return {local:find.get('local'),peer:find.get('peer')}
  }
  function register(value) {
    const local=member(value)
    requireValue(local.machine===machine)
    db.exec('BEGIN IMMEDIATE')
    try {
      const prior=current().local
      requireValue(!prior || prior.pin===local.pin,'LOCAL_IDENTITY_MISMATCH')
      if (!prior) add.run('local',machine,local.cert,local.pin,local.key)
      db.exec('COMMIT')
      return {local:local.pin}
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }
  // expectedPeer is null on initial pairing, or the reviewed previous pin on replacement.
  function enroll(localInput,peerInput,expectedPeer,beforeCommit) {
    const local=member(localInput), peer=member(peerInput)
    requireValue(local.machine===machine && validPeer(machine,peer.machine) && local.key!==peer.key)
    db.exec('BEGIN IMMEDIATE')
    try {
      const prior=current()
      requireValue(!prior.local || prior.local.pin===local.pin,'LOCAL_IDENTITY_MISMATCH')
      requireValue((prior.peer?.pin??null)===expectedPeer,'STALE_ENROLLMENT')
      requireValue(!prior.peer || validPeer(prior.peer.machine,peer.machine),'NEW_TARGET_REQUIRED')
      if (!prior.local) add.run('local',machine,local.cert,local.pin,local.key)
      if (prior.peer) db.prepare("UPDATE enrolled_members SET active=0 WHERE slot='peer' AND active=1").run()
      add.run('peer',peer.machine,peer.cert,peer.pin,peer.key)
      if(prior.peer)beforeCommit?.(local.pin,peer.pin)
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
    return {local:local.pin,peer:peer.pin}
  }
  // Serialize a catalog commit against a concurrent enrollment change by another process.
  function whileCurrent(localPin,peerPin,action) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const latest=current()
      requireValue(latest.local?.pin===localPin && latest.peer?.pin===peerPin,'STALE_ENROLLMENT')
      const result=action()
      db.exec('COMMIT')
      return result
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }
  return {current,register,enroll,whileCurrent,close:()=>db.close()}
}

const protocol='sentionce-twin/1'
const offline=()=>({connected:false,machine:null,state:null,lastSeen:null,synced:false})

// TLS wraps the entire ordered stream, including all application bytes after admission.
export function securePeer({input,output,credential,enrollment,expected,begin}) {
  const {local,peer}=enrollment.current()
  requireValue(local && peer,'PEER_NOT_ENROLLED')
  requireValue(!expected || expected===peer.machine,'PEER_MISMATCH')
  requireValue(credential?.version===1 && credential.role==='twin' &&
    credential.localPin===local.pin && credential.peerPin===peer.pin &&
    Buffer.isBuffer(credential.pfx) && credential.pfx.length>0 && credential.pfx.length<=65536,'IDENTITY_REQUIRED')
  const wire=Duplex.from({readable:input,writable:output})
  const options={pfx:credential.pfx,ca:[peer.cert],minVersion:'TLSv1.3',maxVersion:'TLSv1.3',
    ALPNProtocols:[protocol],rejectUnauthorized:true}
  let socket,server,link,application,closed=false
  const expires=Math.min(...[local,peer].map(entry=>Date.parse(new X509Certificate(entry.cert).validTo)))
  const live=()=>{
    const latest=enrollment.current()
    return Date.now()<expires && latest.peer?.pin===peer.pin && latest.local?.pin===local.pin
  }
  const timer=setTimeout(close,5000)
  timer.unref()
  function close() {
    if (closed) return
    closed=true
    clearTimeout(timer)
    link?.close()
    application?.destroy()
    socket?.destroy()
    wire.destroy()
  }
  function guard() {
    if (closed || !live()) { close(); requireValue(false,'STALE_ENROLLMENT') }
  }
  function ready(stream) {
    socket=stream
    stream.on('error',close)
    stream.once('close',close)
    try {
      guard()
      requireValue(stream.authorized && stream.alpnProtocol===protocol &&
        stream.getPeerCertificate().fingerprint256===peer.pin &&
        stream.getCertificate()?.fingerprint256===local.pin,'PEER_IDENTITY_MISMATCH')
      const greeting=(from,to)=>Buffer.from(JSON.stringify([1,'twin',from,to])+'\n')
      const expectedGreeting=greeting(peer.machine,local.machine)
      const accepted=Buffer.from('ACCEPT/1\n')
      let greetingRead=false
      function admit() {
        try {
          guard()
          if (!greetingRead) {
            const bytes=stream.read(expectedGreeting.length)
            if (!bytes) return
            requireValue(bytes.equals(expectedGreeting))
            greetingRead=true
            stream.write(accepted)
          }
          const confirmation=stream.read(accepted.length)
          if (!confirmation) return
          requireValue(confirmation.equals(accepted))
          stream.off('readable',admit)
          clearTimeout(timer)
          // Check revocation also on queued bulk writes and each admitted read.
          application=new Duplex({
            read(){stream.resume()},
            write(chunk,encoding,done){
              try { guard(); stream.write(chunk,encoding,done) }
              catch (error) { done(error) }
            }
          })
          application.on('error',close)
          stream.on('data',chunk=>{
            try { guard(); if (!application.push(chunk)) stream.pause() }
            catch { close() }
          })
          stream.once('end',()=>application.push(null))
          const commit=action=>enrollment.whileCurrent(local.pin,peer.pin,action)
          link=begin(application,peer.machine,guard,commit,close,
            {localPin:local.pin,peerPin:peer.pin})
          stream.resume()
        } catch { close() }
      }
      stream.on('readable',admit)
      stream.write(greeting(local.machine,peer.machine))
    } catch { close() }
  }
  wire.on('error',close)
  wire.once('close',close)
  try {
    if (local.pin<peer.pin) {
      socket=connect({...options,socket:wire,checkServerIdentity:(_,cert)=>
        cert.fingerprint256===peer.pin?undefined:new Error('PEER_IDENTITY_MISMATCH')},()=>ready(socket))
      socket.on('error',close)
    } else {
      server=createServer({...options,requestCert:true},ready)
      server.on('tlsClientError',close)
      server.emit('connection',wire)
    }
  } catch (error) { close(); throw error }
  return {close,status:()=>{
    if (closed) return offline()
    try { guard(); return link?.status()??offline() } catch { close(); return offline() }
  }}
}
