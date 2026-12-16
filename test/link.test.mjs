import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { Catalog } from '../src/catalog.mjs'
import { startLink } from '../src/link.mjs'

const game = 'Atlas-7', stream = 'Borealis_2'
const tool = {id:'file.read', handler:'file.read', title:'Read', description:'Read a file'}
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function store(t,machine) {
  const db = new Catalog(':memory:',machine,[tool.handler])
  t.after(()=>db.close())
  return db
}
function open(t,machine,db,options={}) {
  const input = new PassThrough(), output = new PassThrough()
  const config = {machine,peer:machine===game?stream:game,input,output,intervalMs:40,health:()=>({machine,state:'SUSPECT'}),
    snapshot:()=>db.exportChanges(),merge:packet=>db.merge(packet),...options}
  const link = startLink(config)
  t.after(link.close)
  return {...link,input:config.input,output:config.output}
}
async function until(fn) {
  for(let i=0;i<300;i++) {
    if(fn()) return
    await sleep(10)
  }
  assert.fail('condition timed out')
}
function connect(t,a,b) {
  const ab = new PassThrough(), ba = new PassThrough()
  const left = open(t,game,a,{input:ba,output:ab})
  const right = open(t,stream,b,{input:ab,output:ba})
  return {left,right,synced:()=>left.status().synced && right.status().synced}
}

test('a protocol violation closes its owning transport exactly once',t=>{
  const db=store(t,game)
  let closures=0
  const link=open(t,game,db,{onClose:()=>{closures++}})
  link.input.write(Buffer.from('{}\n'))
  assert.equal(closures,1)
  link.close()
  assert.equal(closures,1)
})

test('two stores reconcile offline edits, later toggles, conflicts and offline deletions',async t=>{
  const a=store(t,game), b=store(t,stream)
  const first=a.put(tool)
  b.put({...tool,id:'reader'})
  const pair=connect(t,a,b)
  await until(pair.synced)
  assert.deepEqual(a.list(),b.list())
  assert.equal(a.list().length,2)
  assert.equal(pair.left.status().machine,stream)
  assert.equal(pair.right.status().machine,game)
  assert.equal(pair.left.status().state,'SUSPECT')
  assert.ok(Number.isFinite(Date.parse(pair.left.status().lastSeen)))
  const disabled=b.setEnabled(tool.id,false,first.revision)
  await until(()=>a.get(tool.id).revision===disabled.revision && pair.synced())
  pair.left.close()
  pair.right.close()
  a.remove('reader',a.get('reader').revision)
  a.put({...tool,title:'One'},disabled.revision)
  b.put({...tool,title:'Two'},disabled.revision)
  const next=connect(t,a,b)
  await until(next.synced)
  assert.deepEqual(a.exportChanges(),b.exportChanges())
  assert.ok(b.get('reader').deleted)
  assert.ok(a.get(tool.id).conflict)
  assert.deepEqual(b.search('file'),[])
})

const envelope = {v:1,from:stream,to:game}
const heart = {...envelope,kind:'heart',state:'HEALTHY',digest:hash([])}
const line = obj=>JSON.stringify(obj)+'\n'
test('fragmented bytes, stale health, resumed peer, EOF and listener cleanup',async t=>{
  const link=open(t,game,store(t,game))
  assert.deepEqual(link.status(),{connected:false,machine:null,state:null,lastSeen:null,synced:false})
  for(const byte of Buffer.from(line(heart))) link.input.write(Buffer.from([byte]))
  await until(()=>link.status().connected)
  await until(()=>!link.status().connected)
  assert.equal(link.status().synced,false)
  link.input.write(line({...heart,state:'BLOCKED'}))
  assert.equal(link.status().connected,true)
  assert.equal(link.status().state,'BLOCKED')
  link.input.end()
  await until(()=>!link.status().connected)
  link.close()
  for(const event of ['data','end','close','error']) assert.equal(link.input.listenerCount(event),0)
  for(const event of ['drain','close','error','finish']) assert.equal(link.output.listenerCount(event),0)
})

test('invalid peer, destination, extra data, invalid health, commands and malformed bytes close the link',async t=>{
  const db=store(t,game)
  for(const bad of [line({...heart,from:game}),line({...heart,from:'Third'}),line({...heart,to:stream}),
    line({...heart,credentials:'private'}),line({...heart,state:'arbitrary'}),line({...heart,digest:'fake'}),
    line({...heart,kind:'run'}),'bad\n',Buffer.from([255,10]),Buffer.alloc(262145,32)]) {
    const link=open(t,game,db)
    link.input.write(bad)
    await until(()=>link.input.listenerCount('data')===0)
    assert.equal(link.status().connected,false)
  }
  assert.throws(()=>open(t,'bad/id',db),{code:'INVALID_MACHINE'})
})

test('reject forged digest, invalid revision or incomplete ancestry before merge callback',async t=>{
  const a=store(t,game), b=store(t,stream)
  b.setEnabled(tool.id,false,b.put(tool).revision)
  const good=b.exportChanges()
  for(const changes of [good.changes,good.changes.slice(1),[{...good.changes[0],enabled:false}]]) {
    const digest=changes===good.changes?hash([]):hash(changes)
    let calls=0
    const link=open(t,game,a,{merge:()=>calls++})
    link.input.write(line({...heart,digest})+line({...envelope,kind:'catalog',digest,changes,last:true}))
    await until(()=>link.input.listenerCount('data')===0)
    assert.equal(calls,0)
    assert.equal(link.status().synced,false)
  }
})

test('slow output prioritizes heartbeats between bounded catalog batches',async t=>{
  const db=store(t,game)
  for(let i=0;i<45;i++) db.put({...tool,id:'tool'+i,description:'Δ'.repeat(7000)})
  const sent=[]
  const output=new Writable({highWaterMark:1,write(chunk,enc,done){
    sent.push(JSON.parse(chunk))
    setTimeout(done,25)
  }})
  const link=open(t,game,db,{output,intervalMs:40})
  const pulse=setInterval(()=>link.input.write(line(heart)),30)
  t.after(()=>clearInterval(pulse))
  link.input.write(line(heart))
  await until(()=>sent.some(frame=>frame.last))
  const first=sent.findIndex(frame=>frame.kind==='catalog')
  assert.ok(first>0)
  assert.ok(sent.slice(first+1).some(frame=>frame.kind==='heart'))
  assert.equal(sent.flatMap(frame=>frame.changes??[]).length,45)
  assert.ok(output.writableLength<=262145)
  link.close()
})

test('real paired stdio process converges and exits on stream loss', {timeout:6000},async t=>{
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import { Catalog } from './src/catalog.mjs'
    import { startLink } from './src/link.mjs'
    const machine='Borealis_2'
    const db=new Catalog(':memory:',machine,['file.read'])
    db.put(${JSON.stringify(tool)})
    startLink({machine,peer:'Atlas-7',input:process.stdin,output:process.stdout,intervalMs:80,
      health:()=>({machine,state:'ALERT'}),snapshot:()=>db.exportChanges(),merge:p=>db.merge(p)})
    process.on('exit',()=>{if(!db.get('reader')) process.exitCode=2;db.close()})
  `],{cwd:new URL('../',import.meta.url)})
  t.after(()=>{if(child.exitCode===null) child.kill()})
  const exited=once(child,'exit')
  const a=store(t,game)
  a.put({...tool,id:'reader'})
  const link=open(t,game,a,{input:child.stdout,output:child.stdin,intervalMs:80})
  await until(()=>link.status().synced && a.get(tool.id))
  assert.equal(link.status().state,'ALERT')
  link.close()
  child.stdin.end()
  assert.deepEqual(await exited,[0,null])
})

test('configuration and health reject extra private fields, never serialize them',t=>{
  const db=store(t,game)
  assert.throws(()=>open(t,game,db,{command:'unexpected'}),{code:'INVALID_CONFIG'})
  const link=open(t,game,db,{health:()=>({machine:game,state:'ALERT',credential:'private'})})
  assert.equal(link.output.readableLength,0)
  assert.equal(link.input.listenerCount('data'),0)
})

test('losing either stream during transfer cannot commit a prefix',async t=>{
  const a=store(t,game), b=store(t,stream)
  b.put(tool)
  b.put({...tool,id:'second'})
  const {changes,digest}=b.exportChanges()
  for(const side of ['input','output']) {
    const link=open(t,game,a)
    link.input.write(line({...heart,digest})+
      line({...envelope,kind:'catalog',digest,changes:changes.slice(0,1),last:false}))
    await until(()=>link.status().connected)
    link[side].destroy(new Error('stream lost'))
    await until(()=>!link.status().connected)
    assert.deepEqual(a.list(),[])
    assert.equal(link.input.listenerCount('data'),0)
  }
})
