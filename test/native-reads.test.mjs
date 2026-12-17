import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const worker = fileURLToPath(new URL('../src/main.mjs',import.meta.url))
const machine = 'Fixture-Node'
const responseBudget = 6144
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()),'twin-native-reads-'))
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}))
  const files = join(root,'fixture files')
  const state = join(root,'state')
  const deepPath = join(files,'nested','one','two','three','four','five','six','seven')
  mkdirSync(deepPath,{recursive:true})
  const text = Buffer.from('🌍 "quoted" \\ 雪\r\n'.repeat(560))
  const binary = Buffer.from(Array.from({length:16_401},(_,offset)=>offset%256))
  const log = Buffer.from('INFO startup\r\nERROR synthetic failure\r\nINFO restart\r\n')
  const textPath = join(files,'escaped text.txt')
  const binaryPath = join(files,'sample.bin')
  const logPath = join(files,'sample.log')
  const nearPath = join(files,'needle-root.txt')
  const farPath = join(deepPath,'Needle-雪.txt')
  const sidecarPath = join(files,'.twin-needle.txt')
  const written = new Map([
    [textPath,text],[binaryPath,binary],[logPath,log],
    [nearPath,Buffer.from('shallow')],[farPath,Buffer.from('deep')],
    [sidecarPath,Buffer.from('excluded from ordinary reads')]
  ])
  for (const [path,bytes] of written) writeFileSync(path,bytes)
  return {files,state,text,textPath,binary,binaryPath,log,logPath,nearPath,farPath,sidecarPath,written}
}

// Count the bytes actually written, including a CR if a Windows launcher emits CRLF.
async function* frames(stdout) {
  let pending = Buffer.alloc(0)
  for await (const chunk of stdout) {
    pending = pending.length ? Buffer.concat([pending,chunk]) : chunk
    let newline
    while ((newline=pending.indexOf(10))>=0) {
      const frame=pending.subarray(0,newline+1)
      yield {reply:JSON.parse(frame.toString('utf8')),bytes:frame.length}
      pending=pending.subarray(newline+1)
    }
  }
  assert.equal(pending.length,0,'worker ended inside a JSON frame')
}

function connect(state,compact) {
  const profileArgs = compact ? ['--compact'] : []
  const env={...process.env}
  delete env.TWIN_SESSION_CHANNEL
  const child = spawn(process.execPath,[worker,'--machine',machine,'--state',state,'--no-jobs',...profileArgs],
    {cwd:dirname(state),env,stdio:['pipe','pipe','pipe'],windowsHide:true,timeout:20_000,killSignal:'SIGKILL'})
  let stderr = '', processError
  child.stderr.setEncoding('utf8').on('data',chunk=>{stderr += chunk})
  child.once('error',error=>{processError=error})
  child.stdin.on('error',error=>{processError ??= error})
  const finished = new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})))
  const output = frames(child.stdout)
  let requests = 0, replyBytes = 0
  const started = performance.now()

  async function request(method,params={}) {
    const id = ++requests
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
    const {value,done} = await output.next()
    if (done) {
      const {code,signal} = await finished
      assert.fail(`Worker ended before ${method} (${code ?? signal}): ${processError?.message ?? stderr.trim()}`)
    }
    const {reply,bytes}=value
    replyBytes += bytes
    assert.equal(reply.jsonrpc,'2.0')
    assert.equal(reply.id,id)
    return {reply,bytes}
  }

  function call(mode,ref,args,options={}) {
    const name = 'capabilities.'+(compact?'define':mode)
    const input = {ref,...(compact && mode==='read' && {mode}),...(args && {args}),...options}
    return request('tools/call',{name,arguments:input})
  }

  return {
    async initialize() {
      const {reply} = await request('initialize',{
        protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'native-read-regression',version:'1'}
      })
      assert.equal(reply.result.protocolVersion,'2025-11-25')
      assert.equal(reply.result.serverInfo.name,'Twin '+machine)
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    },
    describe: ref=>call('describe',ref),
    read: (ref,args,options)=>call('read',ref,args,options),
    metrics: ()=>({requests,replyBytes,elapsedMs:Math.round(performance.now()-started)}),
    async close() {
      child.stdin.end()
      const {code,signal} = await finished
      assert.equal(signal,null,stderr)
      assert.ifError(processError)
      assert.equal(code,0,stderr)
    }
  }
}

function result({reply}) {
  assert.ok(reply.result && !reply.result.isError,JSON.stringify(reply))
  const {content,structuredContent} = reply.result
  assert.deepEqual(JSON.parse(content[0].text),structuredContent)
  return structuredContent
}

async function readAll(rpc,path,encoding,expected) {
  let offset=0, pages=0, maxReplyBytes=0
  const parts = []
  while (offset<expected.length) {
    const packet = await rpc.read('host.file.read',{path,offset,length:65_536,encoding},{maxResponseBytes:responseBudget})
    assert.ok(packet.bytes<=responseBudget)
    maxReplyBytes = Math.max(packet.bytes,maxReplyBytes)
    const page = result(packet)
    assert.equal(page.size,expected.length)
    assert.equal(page.encoding,encoding)
    assert.equal(page.offset,offset)
    const actual = Buffer.from(page.data,encoding)
    assert.ok(page.bytes>0,'a successful page must advance the byte offset')
    assert.equal(page.bytes,actual.length)
    assert.deepEqual(actual,expected.subarray(offset,offset+page.bytes))
    parts.push(actual)
    offset += page.bytes
    assert.equal(page.eof,offset===expected.length)
    pages++
  }
  assert.ok(pages>1,'fixture must cross the response budget')
  assert.deepEqual(Buffer.concat(parts),expected)
  return {pages,maxReplyBytes}
}

for (const compact of [false,true]) {
  const profile = compact?'compact':'standard'
  test(`native stdio reads return exact fixture data and refuse invalid requests (${profile})`,{timeout:30_000},async t=>{
    const f = fixture(t)
    const rpc = connect(f.state,compact)
    try {
      await rpc.initialize()
      for (const ref of ['host.file.inspect','host.file.hash','host.file.read','host.directory.list','host.file.search']) {
        const capability = result(await rpc.describe(ref))
        assert.equal(capability.target,machine)
        assert.equal(capability.readOnly,true)
        assert.match(capability.revision,/^[a-f0-9]{64}$/)
        assert.equal(capability.inputSchema.type,'object')
      }
      assert.deepEqual(result(await rpc.read('host.file.inspect',{path:f.binaryPath})),{
        type:'file',size:f.binary.length,modified:statSync(f.binaryPath).mtime.toISOString()
      })
      assert.equal(result(await rpc.read('host.file.inspect',{path:f.files})).type,'directory')
      assert.deepEqual(result(await rpc.read('host.file.hash',{path:f.binaryPath})),{
        size:f.binary.length,sha256:sha256(f.binary)
      })
      const middle = result(await rpc.read('host.file.read',{path:f.binaryPath,offset:250,length:16,encoding:'base64'}))
      assert.equal(middle.offset,250)
      assert.equal(middle.bytes,16)
      assert.deepEqual(Buffer.from(middle.data,'base64'),f.binary.subarray(250,266))
      const pastEnd = result(await rpc.read('host.file.read',{path:f.binaryPath,offset:f.binary.length+1,encoding:'base64'}))
      assert.deepEqual({bytes:pastEnd.bytes,data:pastEnd.data,eof:pastEnd.eof},{bytes:0,data:'',eof:true})

      const utf8 = await readAll(rpc,f.textPath,'utf8',f.text)
      const base64 = await readAll(rpc,f.binaryPath,'base64',f.binary)
      const rawLog = result(await rpc.read('host.file.read',{path:f.logPath}))
      assert.equal(rawLog.eof,true)
      assert.deepEqual(Buffer.from(rawLog.data,'utf8'),f.log)

      const listing = result(await rpc.read('host.directory.list',{path:f.files}))
      const publicNames = readdirSync(f.files).filter(name=>!name.startsWith('.twin-')).sort()
      assert.deepEqual(listing.entries.map(entry=>entry.name).sort(),publicNames)
      assert.equal(listing.truncated,false)
      assert.equal(listing.entries.find(entry=>entry.name==='nested').type,'directory')
      const one = result(await rpc.read('host.directory.list',{path:f.files,limit:1}))
      assert.equal(one.entries.length,1)
      assert.equal(one.truncated,true)
      const found = result(await rpc.read('host.file.search',{path:f.files,query:'NEEDLE'}))
      assert.deepEqual(found.matches.map(entry=>entry.path).sort(),[f.nearPath,f.farPath].sort())
      assert.equal(found.truncated,false)
      assert.equal(found.skipped,0)
      const first = result(await rpc.read('host.file.search',{path:f.files,query:'NEEDLE',limit:1}))
      assert.equal(first.matches.length,1)
      assert.equal(first.truncated,true)

      for (const [ref,args,code] of [
        ['host.file.read',{path:'relative.txt'},'INVALID_INPUT'],
        ['host.file.read',{path:join(f.files,'missing.txt')},'ENOENT'],
        ['host.file.read',{path:f.files},'NOT_FILE'],
        ['host.file.read',{path:f.binaryPath},'INVALID_UTF8'],
        ['host.file.read',{path:f.textPath,length:1},'RANGE_TOO_SMALL'],
        ['host.file.read',{path:f.binaryPath,length:65_537,encoding:'base64'},'INVALID_INPUT'],
        ['host.file.read',{path:f.logPath,level:'ERROR'},'INVALID_INPUT'],
        ['host.file.read',{path:f.sidecarPath},'UNSAFE_PATH'],
        ['host.file.read',{path:join(f.state,'operations.sqlite')},'PROTECTED_STATE'],
        ['host.directory.list',{path:f.binaryPath},'NOT_DIRECTORY'],
        ['host.file.stage',{path:f.textPath,content:'must not be written',expectedSha256:sha256(f.text)},'READ_ONLY_REQUIRED']
      ]) {
        const {reply} = await rpc.read(ref,args)
        assert.equal(reply.result?.isError,true,ref)
        assert.deepEqual(reply.result.structuredContent,{code},ref)
        assert.deepEqual(JSON.parse(reply.result.content[0].text),{code},ref)
      }
      assert.deepEqual(readdirSync(f.files).filter(name=>!name.startsWith('.twin-')).sort(),publicNames)
      assert.deepEqual(readdirSync(f.files).filter(name=>name.startsWith('.twin-')),['.twin-needle.txt'])
      for (const [path,bytes] of f.written) assert.deepEqual(readFileSync(path),bytes)
      t.diagnostic(JSON.stringify({profile,utf8,base64,...rpc.metrics()}))
    } finally {
      await rpc.close()
    }
  })
}
