import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

test('native observation transport stays bounded, private and fresh',
  {skip:process.platform!=='win32',timeout:15000}, async t=>{
    const folder=mkdtempSync(join(tmpdir(),'twin-status-'))
    const name='TwinStatus-'+randomUUID().replaceAll('-','')
    const cases=[
      ['not-json\n',0,'unknown'],
      ['x'.repeat(257),0,'unknown'],
      ['{"status":"ready","ageMs":-10}\n',0,'unknown'],
      ['{"status":"ready","ageMs":2970}\n',80,'unknown'],
      ['{"status":"ready","ageMs":0}\n',900,'unknown'],
      ['{"status":"ready","ageMs":5,"session":91,"user":"private"}\n',0,'ready'],
      ['{"status":"waiting"}\n',0,'waiting']
    ]
    let calls=0
    const sockets=new Set()
    const server=createServer(socket=>{
      sockets.add(socket)
      const [value,delay]=cases[calls++]??['',0]
      const timer=setTimeout(()=>socket.end(value),delay)
      socket.on('error',()=>{})
      socket.on('close',()=>{clearTimeout(timer);sockets.delete(socket)})
    })
    let child,finished
    t.after(async()=>{
      if(child){
        if(child.exitCode===null) child.kill()
        await finished
      }
      for(const socket of sockets) socket.destroy()
      if(server.listening) await new Promise(resolve=>server.close(resolve))
      rmSync(folder,{recursive:true,force:true})
    })
    server.listen('\\\\.\\pipe\\'+name)
    await once(server,'listening')
    child=spawn(process.execPath,[fileURLToPath(new URL('../src/main.mjs',import.meta.url)),
      '--machine','Atlas-7','--state',join(folder,'state')],
      {windowsHide:true,env:{...process.env,TWIN_SESSION_CHANNEL:name}})
    finished=once(child,'exit')
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
    let next=0
    function send(message){child.stdin.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n')}
    async function request(method,params){
      send({id:++next,method,params})
      const line=await lines.next()
      assert.equal(line.done,false)
      const response=JSON.parse(line.value)
      assert.equal(response.id,next)
      assert.equal(response.error,undefined)
      assert.ok(!response.result.isError)
      return response.result.structuredContent
    }
    await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'status',version:'1'}})
    send({method:'notifications/initialized'})
    for(const [,,expected] of cases){
      const {desktop}=await request('tools/call',{name:'capabilities.read',arguments:{ref:'host.mcp.heart'}})
      assert.equal(desktop.status,expected)
      if(expected==='ready'){
        assert.deepEqual(Object.keys(desktop).sort(),['ageMs','status'])
        assert.ok(desktop.ageMs>=5 && desktop.ageMs<3000)
      }else assert.deepEqual(desktop,{status:expected})
    }
    assert.equal(calls,cases.length)
    child.stdin.end()
    assert.equal((await finished)[0],0)
  })
