import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const worker = fileURLToPath(new URL('../src/main.mjs',import.meta.url))
const ref = 'host.log.read'

function connect(state,compact) {
  const profile = compact ? ['--compact'] : []
  const child = spawn(process.execPath,[worker,'--machine','Log-Fixture','--state',state,'--no-jobs',...profile],
    {stdio:['pipe','pipe','pipe'],windowsHide:true,timeout:20_000})
  let stderr='', processError, id=0
  child.stderr.setEncoding('utf8').on('data',chunk=>{stderr+=chunk})
  child.once('error',error=>{processError=error})
  child.stdin.on('error',error=>{processError ??= error})
  const exited = new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})))
  const lines = createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()

  async function request(method,params) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n')
    const {value:line,done} = await lines.next()
    assert.equal(done,false,`Worker ended before ${method}: ${processError?.message ?? stderr}`)
    const reply = JSON.parse(line)
    assert.equal(reply.id,id)
    assert.equal(reply.jsonrpc,'2.0')
    return {reply,bytes:Buffer.byteLength(line)+1}
  }

  function call(mode,reference,args,maxResponseBytes) {
    const name = 'capabilities.'+(compact?'define':mode)
    const parameters = {ref:reference,...(args && {args}),
      ...(compact && mode==='read' && {mode}),...(maxResponseBytes && {maxResponseBytes})}
    return request('tools/call',{name,arguments:parameters})
  }

  return {
    async initialize() {
      const {reply} = await request('initialize',{
        protocolVersion:'2025-11-25',clientInfo:{name:'log-regression',version:'1'},capabilities:{}
      })
      assert.equal(reply.result.protocolVersion,'2025-11-25')
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    },
    describe:()=>call('describe',ref),
    read:(args,budget)=>call('read',ref,args,budget),
    readRange:args=>call('read','host.file.read',args),
    async close() {
      child.stdin.end()
      const {code,signal} = await exited
      assert.ifError(processError)
      assert.equal(signal,null,stderr)
      assert.equal(code,0,stderr)
    }
  }
}

function payload({reply},code) {
  assert.ok(reply.result,JSON.stringify(reply))
  assert.equal(reply.result.isError,code?true:undefined,JSON.stringify(reply))
  const value=reply.result.structuredContent
  assert.deepEqual(JSON.parse(reply.result.content[0].text),value)
  if (code) assert.equal(value.code,code,JSON.stringify(reply))
  return value
}

async function pages(rpc,args,budget) {
  const found=[]
  let cursor
  for(let attempt=0;attempt<100;attempt++) {
    const packet=await rpc.read({...args,...(cursor && {cursor})},budget)
    if (budget) assert.ok(packet.bytes<=budget)
    const result=payload(packet)
    if (args.maxBytes) assert.ok(result.scannedBytes<=args.maxBytes)
    if (args.maxLines) assert.ok(result.scannedLines<=args.maxLines)
    found.push(result)
    if (!result.nextCursor) return found
    assert.notEqual(result.nextCursor,cursor)
    cursor=result.nextCursor
  }
  assert.fail('Continuation never terminated')
}

for (const compact of [false,true]) {
  test(`filtered log file reads and continuation over stdio, compact=${compact}`,{timeout:30_000},async t=>{
    const root=mkdtempSync(join(realpathSync(tmpdir()),'twin-log-'))
    t.after(()=>rmSync(root,{recursive:true,force:true}))
    const state=join(root,'state')
    const path=join(root,'fixture log.txt')
    const fixture=Buffer.from([
      'INFO normal\n','[WARNING] TOKEN [literal]*\r\n','ERROR: TOKEN [literal]* 雪\n',
      'ERROR: token [literal]* ignored by case\n','an unlabelled line TOKEN\n','FATAL unfinished'
    ].join(''))
    writeFileSync(path,fixture)
    const rpc=connect(state,compact)
    try {
      await rpc.initialize()
      const description=payload(await rpc.describe())
      assert.equal(description.ref,ref)
      assert.equal(description.readOnly,true)
      assert.deepEqual(description.inputSchema.required,['path'])

      const selected=payload(await rpc.read({path,contains:'TOKEN [literal]*',severity:'error'}))
      assert.deepEqual(selected.lines.map(row=>[row.text,row.severity]),[['ERROR: TOKEN [literal]* 雪','error']])
      const row=selected.lines[0]
      assert.equal(fixture.subarray(row.offset,row.endOffset).toString(),'ERROR: TOKEN [literal]* 雪\n')
      assert.deepEqual(selected.incompleteTail,{offset:fixture.indexOf('FATAL'),bytes:Buffer.byteLength('FATAL unfinished')})
      assert.equal(selected.stopReason,'incomplete_tail')
      assert.equal(selected.truncated,true)
      assert.equal(selected.eof,true)
      assert.equal(selected.nextCursor,null)
      const warns=payload(await rpc.read({path,severity:'warn'}))
      assert.deepEqual(warns.lines.map(row=>row.text),['[WARNING] TOKEN [literal]*'])
      assert.deepEqual(readFileSync(path),fixture)

      const first=payload(await rpc.read({path,maxLines:1}))
      assert.equal(first.stopReason,'line_limit')
      assert.ok(first.nextCursor)
      payload(await rpc.read({path,cursor:first.nextCursor,contains:'TOKEN'}),'INVALID_LOG_CURSOR')
      payload(await rpc.read({path,cursor:'garbage'}),'INVALID_LOG_CURSOR')
      appendFileSync(path,' complete\n')
      payload(await rpc.read({path,cursor:first.nextCursor}),'LOG_CHANGED')
      assert.equal(payload(await rpc.read({path,severity:'fatal'})).lines[0].text,'FATAL unfinished complete')
      const beforeRotation=payload(await rpc.read({path,maxLines:1}))
      const previous=join(root,'rotated log.txt')
      renameSync(path,previous)
      writeFileSync(path,readFileSync(previous))
      payload(await rpc.read({path,cursor:beforeRotation.nextCursor}),'LOG_CHANGED')

      const lines=Array.from({length:22},(_,i)=>`INFO ${i} ${'雪"\\'.repeat(110)}`)
      const manyPath=join(root,'many.txt')
      writeFileSync(manyPath,lines.join('\n')+'\n')
      const bounded=await pages(rpc,{path:manyPath},6144)
      assert.ok(bounded.length>1)
      assert.ok(bounded.some(page=>page.stopReason==='response_limit'))
      assert.deepEqual(bounded.flatMap(page=>page.lines.map(line=>line.text)),lines)
      const summary=payload(await rpc.read({path:manyPath,maxLines:1},1024))
      assert.equal(summary.lines[0].textOmitted,true)
      assert.equal(summary.lines[0].text,undefined)
      const {offset,endOffset}=summary.lines[0]
      const range=payload(await rpc.readRange({path:manyPath,offset,length:endOffset-offset}))
      assert.equal(range.data,lines[0]+'\n')

      const longPath=join(root,'long.txt')
      writeFileSync(longPath,`INFO first\nWARN ${'x'.repeat(120)}\nERROR last\n`)
      const smaller=await pages(rpc,{path:longPath,maxBytes:40,maxLines:2})
      assert.deepEqual(smaller.flatMap(page=>page.lines.map(line=>line.text)),['INFO first','ERROR last'])
      assert.equal(smaller.reduce((sum,page)=>sum+page.skippedLongLines,0),1)
      assert.equal(smaller.at(-1).eof,true)

      const invalidPath=join(root,'invalid.txt')
      writeFileSync(invalidPath,Buffer.from([0xff,0x0a]))
      payload(await rpc.read({path:invalidPath}),'INVALID_UTF8')
      payload(await rpc.read({path:root}),'NOT_FILE')
      payload(await rpc.read({path:join(state,'operations.sqlite')}),'PROTECTED_STATE')
      payload(await rpc.read({path,severity:'invalid'}),'INVALID_INPUT')
      payload(await rpc.read({path,maxBytes:65_537}),'INVALID_INPUT')
      payload(await rpc.read({path,maxLines:201}),'INVALID_INPUT')
    } finally {await rpc.close()}
  })
}
