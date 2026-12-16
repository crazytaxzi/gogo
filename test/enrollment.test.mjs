import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Duplex, PassThrough } from 'node:stream'
import { connect } from 'node:tls'
import { setTimeout as delay } from 'node:timers/promises'
import { createApp } from '../src/app.mjs'

// Windows CNG creates ephemeral keys. Only the fixture process receives its PFX.
export function identity(machine) {
  const script=`
    $ErrorActionPreference='Stop'
    $key=[Security.Cryptography.RSACng]::new(2048)
    $req=[Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=R6Fixture',$key,
      [Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $cert=$req.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5),[DateTimeOffset]::UtcNow.AddDays(1))
    [Convert]::ToBase64String($cert.RawData)
    [Convert]::ToBase64String($cert.Export([Security.Cryptography.X509Certificates.X509ContentType]::Pfx,''))
    $cert.Dispose()
    $key.Dispose()`
  const [der,pfx]=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],
    {encoding:'utf8',windowsHide:true}).trim().split(/\r?\n/)
  const cert=new X509Certificate(Buffer.from(der,'base64'))
  return {member:{machine,role:'twin',cert:cert.toString()},pin:cert.fingerprint256,pfx:Buffer.from(pfx,'base64')}
}
export const control=(local,peer)=>({version:1,role:'twin',localPin:local.pin,peerPin:peer.pin,pfx:local.pfx})

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  test('local approval checks roles, collisions, previous pin and retired identity',t=>{
    const root=mkdtempSync(join(tmpdir(),'enroll-'))
    const a=identity('Atlas-7'), b=identity('Borealis_2'), c=identity('Cygnus')
    const app=createApp({machine:a.member.machine,stateDir:root})
    t.after(()=>{app.close();rmSync(root,{recursive:true,force:true})})
    assert.deepEqual(app.register(a.member),{local:a.pin})
    assert.deepEqual(app.register(a.member),{local:a.pin})
    assert.throws(()=>app.register({...c.member,machine:a.member.machine}),{code:'LOCAL_IDENTITY_MISMATCH'})
    assert.throws(()=>app.attachPeer({input:new PassThrough(),output:new PassThrough(),credential:control(a,b)}),
      {code:'PEER_NOT_ENROLLED'})
    const approve=(peer,prev=null)=>app.enroll(a.member,peer,prev)
    assert.throws(()=>approve({...b.member,role:'worker'}))
    assert.throws(()=>approve({...b.member,machine:'aTlas-7'}))
    assert.throws(()=>approve({...b.member,cert:a.member.cert}))
    assert.deepEqual(approve(b.member),{local:a.pin,peer:b.pin})
    assert.throws(()=>approve(c.member),{code:'STALE_ENROLLMENT'})
    assert.throws(()=>approve({...c.member,machine:b.member.machine},b.pin),{code:'NEW_TARGET_REQUIRED'})
    assert.deepEqual(approve(c.member,b.pin),{local:a.pin,peer:c.pin})
    assert.throws(()=>approve(b.member,c.pin))
    const input=new PassThrough(),output=new PassThrough()
    const attach=credential=>app.attachPeer({input,output,credential})
    assert.throws(()=>attach(control(a,b)),{code:'IDENTITY_REQUIRED'})
    assert.throws(()=>attach({...control(a,c),version:2}),{code:'IDENTITY_REQUIRED'})
    assert.throws(()=>attach({...control(a,c),role:'worker'}),{code:'IDENTITY_REQUIRED'})
    assert.throws(()=>attach({...control(a,c),pfx:undefined}),{code:'IDENTITY_REQUIRED'})
    const restored=new DatabaseSync(join(root,'continuity.sqlite'))
    try {
      restored.exec('BEGIN IMMEDIATE')
      restored.prepare("UPDATE enrolled_members SET active=0 WHERE slot='peer'").run()
      restored.prepare("UPDATE enrolled_members SET active=1 WHERE pin=?").run(b.pin)
      restored.exec('COMMIT')
    } finally { restored.close() }
    assert.throws(()=>attach(control(a,c)),{code:'IDENTITY_REQUIRED'})
  })
  test('TLS negotiation and reciprocal role, target and receipt precede LINK data',async t=>{
    const root=mkdtempSync(join(tmpdir(),'admission-'))
    const [client,server]=[identity('East'),identity('West')].sort((a,b)=>a.pin<b.pin?-1:1)
    const app=createApp({machine:server.member.machine,stateDir:root})
    t.after(()=>{app.close();rmSync(root,{recursive:true,force:true})})
    app.enroll(server.member,client.member,null)
    const from=client.member.machine,to=server.member.machine
    for (const [alpn,proof,ack] of [
      ['sentionce-twin/2',[1,'twin',from,to],true],
      ['sentionce-twin/1',[2,'twin',from,to],true],
      ['sentionce-twin/1',[1,'worker',from,to],true],
      ['sentionce-twin/1',[1,'twin',to,from],true],
      ['sentionce-twin/1',[1,'twin',from,to],false]
    ]) {
      const outbound=new PassThrough(),inbound=new PassThrough()
      const link=app.attachPeer({input:inbound,output:outbound,credential:control(server,client)})
      const wire=Duplex.from({readable:outbound,writable:inbound})
      wire.on('error',()=>{})
      const socket=connect({socket:wire,pfx:client.pfx,ca:[server.member.cert],minVersion:'TLSv1.3',
        ALPNProtocols:[alpn],checkServerIdentity:(_,cert)=>cert.fingerprint256===server.pin?undefined:new Error()})
      let bytes=''
      socket.on('data',chunk=>{bytes+=chunk.toString()})
      socket.on('error',()=>{})
      socket.on('secureConnect',()=>socket.write(JSON.stringify(proof)+'\n'+(ack?'ACCEPT/1\n':'')))
      await delay(175)
      assert.equal(link.status().connected,false)
      assert.doesNotMatch(bytes,/"kind"/)
      if (!ack) assert.match(bytes,/ACCEPT\/1/)
      socket.destroy()
      link.close()
    }
  })
  test('captured TLS bytes and an unapproved key cannot establish a fresh link',async t=>{
    const root=mkdtempSync(join(tmpdir(),'session-'))
    const a=identity('Atlas-7'),b=identity('Borealis_2'),c=identity('Cygnus')
    const first=createApp({machine:a.member.machine,stateDir:join(root,'a')})
    const second=createApp({machine:b.member.machine,stateDir:join(root,'b')})
    t.after(()=>{first.close();second.close();rmSync(root,{recursive:true,force:true})})
    first.enroll(a.member,b.member,null)
    second.enroll(b.member,a.member,null)
    const left=new PassThrough(),right=new PassThrough(),received=[]
    right.on('data',data=>received.push(Buffer.from(data)))
    const one=first.attachPeer({input:right,output:left,credential:control(a,b),intervalMs:100})
    second.attachPeer({input:left,output:right,credential:control(b,a),intervalMs:100})
    const deadline=Date.now()+4000
    while (!one.status().connected && Date.now()<deadline) await delay(20)
    assert.equal(one.status().connected,true)
    const replay=new PassThrough(),sink=new PassThrough()
    sink.resume()
    const attempt=first.attachPeer({input:replay,output:sink,credential:control(a,b)})
    replay.end(Buffer.concat(received))
    await delay(200)
    assert.equal(attempt.status().connected,false)
    assert.equal(one.status().connected,true)
    const x=new PassThrough(),y=new PassThrough()
    const wrong=first.attachPeer({input:y,output:x,credential:control(a,b)})
    second.attachPeer({input:x,output:y,credential:{...control(b,a),pfx:c.pfx}})
    await delay(200)
    assert.equal(wrong.status().connected,false)
    assert.equal(one.status().connected,true)
    first.enroll(a.member,c.member,b.pin)
    assert.equal(one.status().connected,false)
  })
}
