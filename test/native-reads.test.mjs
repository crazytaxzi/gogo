import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { createApp } from '../src/app.mjs'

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

function connect(state,compact,machineName=machine,preload) {
  const setup=preload?['--import','data:text/javascript;base64,'+Buffer.from(preload).toString('base64')]:[]
  const profileArgs = compact ? ['--compact'] : []
  const env={...process.env}
  delete env.TWIN_SESSION_CHANNEL
  const child = spawn(process.execPath,[...setup,worker,'--machine',machineName,'--state',state,'--no-jobs',...profileArgs],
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
    const input = {ref,...(compact && mode!=='describe' && {mode}),...(args && {args}),...options}
    return request('tools/call',{name,arguments:input})
  }

  return {
    async initialize() {
      const {reply} = await request('initialize',{
        protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'native-read-regression',version:'1'}
      })
      assert.equal(reply.result.protocolVersion,'2025-11-25')
      assert.equal(reply.result.serverInfo.name,'Twin '+machineName)
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    },
    describe: ref=>call('describe',ref),
    read: (ref,args,options)=>call('read',ref,args,options),
    run: (ref,args,operationId)=>call('run',ref,args,{operationId,target:machineName}),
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
  test(`drive capacity via stdio is path-specific and read only (${profile})`,async t=>{
    const f=fixture(t)
    const rpc=connect(f.state,compact)
    const ref='host.drive.inspect'
    try {
      await rpc.initialize()
      const schema=result(await rpc.describe(ref))
      assert.equal(schema.readOnly,true)
      assert.equal(schema.handler,'drive.inspect')
      const db=join(f.state,'operations.sqlite')
      const alias=join(dirname(f.files),'db-alias')
      linkSync(db,alias)
      const stats=statfsSync(f.files,{bigint:true})
      const unit=stats.frsize || stats.bsize
      const packet=await rpc.read(ref,{path:f.files},{maxResponseBytes:2048})
      assert.ok(packet.bytes<=2048)
      const capacity=result(packet)
      assert.deepEqual(Object.keys(capacity).sort(),['availableBytes','freeBytes','totalBytes'])
      assert.equal(capacity.totalBytes,String(unit*stats.blocks))
      for (const key of ['freeBytes','availableBytes']) assert.match(capacity[key],/^-?\d+$/)
      assert.ok(BigInt(capacity.availableBytes)<=BigInt(capacity.freeBytes))
      assert.ok(BigInt(capacity.freeBytes)<=BigInt(capacity.totalBytes))
      for (const [args,code] of [
        [{},'INVALID_INPUT'],[{path:'relative'},'INVALID_INPUT'],
        [{path:f.files,write:true},'INVALID_INPUT'],[{path:f.binaryPath},'NOT_DIRECTORY'],
        [{path:join(f.files,'missing')},'ENOENT'],[{path:f.sidecarPath},'UNSAFE_PATH'],
        [{path:db},'PROTECTED_STATE'],[{path:alias},'PROTECTED_STATE']
      ]) {
        const {reply}=await rpc.read(ref,args)
        assert.deepEqual(reply.result.structuredContent,{code})
        assert.equal(reply.result.isError,true)
      }
      assert.equal(result(await rpc.read(ref,{path:f.files})).totalBytes,capacity.totalBytes)
      for (const [path,bytes] of f.written) assert.deepEqual(readFileSync(path),bytes)
    } finally { await rpc.close() }
  })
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

for (const compact of [false,true]) {
  const profile=compact?'compact':'standard'
  const ref='host.file.find'
  test(`file.find scans binary windows and pages overlapping byte offsets (${profile})`,async t=>{
    const f=fixture(t), rpc=connect(f.state,compact)
    const path=join(f.files,'literal.bin')
    try {
      await rpc.initialize()
      const schema=result(await rpc.describe(ref))
      assert.equal(schema.readOnly,true)
      assert.equal(schema.handler,'file.find')
      const query='雪.🌍雪'
      const data=Buffer.concat([Buffer.alloc(16384,255),Buffer.from('雪.🌍雪.🌍雪')])
      writeFileSync(path,data)
      const first=result(await rpc.read(ref,{path,query}))
      assert.deepEqual(first.offsets,[])
      assert.equal(first.eof,false)
      assert.ok(first.nextCursor)
      const second=result(await rpc.read(ref,{path,query,maxBytes:1,cursor:first.nextCursor}))
      assert.deepEqual(second.offsets,[16384])
      assert.equal(second.eof,false)
      assert.deepEqual(result(await rpc.read(ref,{path,query,cursor:second.nextCursor})),
        {offsets:[16392],nextCursor:null,eof:true})
      assert.deepEqual(readFileSync(path),data)

      const dense=Buffer.from('x'.repeat(65535)+'a'.repeat(206))
      writeFileSync(path,dense)
      const defaults=result(await rpc.read(ref,{path,query:'x'}))
      assert.deepEqual(defaults.offsets,Array.from({length:50},(_,i)=>i))
      assert.ok(defaults.nextCursor)
      const offsets=[]
      let cursor, maxFrame=0
      do {
        const packet=await rpc.read(ref,{path,query:'aa',maxBytes:65536,limit:100,cursor},{maxResponseBytes:1024})
        assert.ok(packet.bytes<=1024)
        maxFrame=Math.max(maxFrame,packet.bytes)
        const page=result(packet)
        assert.deepEqual(Object.keys(page).sort(),['eof','nextCursor','offsets'])
        assert.equal(page.eof,page.nextCursor===null)
        assert.ok(page.offsets.length>0 && page.offsets.length<100)
        offsets.push(...page.offsets)
        assert.ok(offsets.length<=205)
        cursor=page.nextCursor
      } while (cursor)
      assert.deepEqual(offsets,Array.from({length:205},(_,i)=>65535+i))
      assert.deepEqual(readFileSync(path),dense)
      t.diagnostic(JSON.stringify({profile,maxFrame,...rpc.metrics()}))
    } finally { await rpc.close() }
  })

  test(`file.find validates cursors, inputs and protected files (${profile})`,async t=>{
    const f=fixture(t), rpc=connect(f.state,compact)
    const path=join(f.files,'cursor.txt'), query='Aa'
    writeFileSync(path,'AaAaAAaa')
    try {
      await rpc.initialize()
      const page=result(await rpc.read(ref,{path,query,limit:1}))
      assert.deepEqual(page.offsets,[0])
      const cursor=page.nextCursor
      assert.ok(cursor)
      const db=join(f.state,'operations.sqlite'), alias=join(f.files,'db-alias')
      linkSync(db,alias)
      for (const [args,code] of [
        [{path},'INVALID_INPUT'],[{query},'INVALID_INPUT'],
        ...[{query:''},{query:'🌍'.repeat(129)},{maxBytes:0},{maxBytes:65537},
          {limit:0},{limit:101},{regex:true},{path:'relative'}].map(extra=>[{path,query,...extra},'INVALID_INPUT']),
        [{path,query,cursor:'bogus'},'INVALID_FIND_CURSOR'],
        [{path,query,cursor:cursor.slice(0,-1)+(cursor.endsWith('2')?'3':'2')},'INVALID_FIND_CURSOR'],
        [{path,query:'aa',cursor},'INVALID_FIND_CURSOR'],
        [{path:f.nearPath,query,cursor},'INVALID_FIND_CURSOR'],
        [{path:f.files,query},'NOT_FILE'],[{path:f.sidecarPath,query},'UNSAFE_PATH'],
        [{path:db,query},'PROTECTED_STATE'],[{path:alias,query},'PROTECTED_STATE']
      ]) {
        const {reply}=await rpc.read(ref,args)
        assert.equal(reply.result.isError,true)
        assert.deepEqual(reply.result.structuredContent,{code})
      }
      assert.deepEqual(result(await rpc.read(ref,{path,query,cursor})),{offsets:[2,5],nextCursor:null,eof:true})
      assert.deepEqual(result(await rpc.read(ref,{path,query:'.*'})),{offsets:[],nextCursor:null,eof:true})
      writeFileSync(path,'')
      const stale=await rpc.read(ref,{path,query,cursor})
      assert.equal(stale.reply.result.isError,true)
      assert.deepEqual(stale.reply.result.structuredContent,{code:'FILE_CHANGED'})
      assert.deepEqual(result(await rpc.read(ref,{path,query})),{offsets:[],nextCursor:null,eof:true})
      for (const [name,bytes] of f.written) assert.deepEqual(readFileSync(name),bytes)
    } finally { await rpc.close() }
  })
}

for (const compact of [false,true]) {
  const profile=compact?'compact':'standard'
  test(`media.inspect reads only PNG and GIF header metadata via stdio (${profile})`,async t=>{
    const {crc32}=await import('node:zlib')
    const f=fixture(t)
    const rpc=connect(f.state,compact)
    const ref='host.media.inspect'
    const path=join(f.files,'header.bin')
    const png=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489','hex')
    function ihdr(width,height,...fields) {
      const data=Buffer.from(png)
      data.writeUInt32BE(width,16)
      data.writeUInt32BE(height,20)
      data.set(fields,24)
      data.writeUInt32BE(crc32(data.subarray(12,29)),29)
      return data
    }
    const gif=Buffer.from('GIF89a\x01\x02\xff\xff\0\0\0','latin1')
    async function inspect(data,expected) {
      writeFileSync(path,data)
      const packet=await rpc.read(ref,{path},{maxResponseBytes:2048})
      assert.ok(packet.bytes<=2048)
      if (typeof expected==='string') {
        assert.equal(packet.reply.result.isError,true)
        assert.deepEqual(packet.reply.result.structuredContent,{code:expected})
        assert.deepEqual(JSON.parse(packet.reply.result.content[0].text),{code:expected})
      } else assert.deepEqual(result(packet),expected)
      assert.deepEqual(readFileSync(path),data)
    }
    try {
      await rpc.initialize()
      const capability=result(await rpc.describe(ref))
      assert.equal(capability.handler,'media.inspect')
      assert.equal(capability.readOnly,true)
      assert.deepEqual(capability.inputSchema.required,['path'])
      assert.deepEqual(Object.keys(capability.inputSchema.properties),['path'])
      await inspect(png,{format:'png',width:1,height:1})
      for (const [depth,color] of [[1,0],[16,2],[4,3],[16,4],[8,6]]) {
        await inspect(ihdr(0x7fffffff,513,depth,color,0,0,1),{format:'png',width:0x7fffffff,height:513})
      }
      await inspect(gif,{format:'gif',width:513,height:65535})
      await inspect(Buffer.concat([Buffer.from('GIF87a'),gif.subarray(6)]),
        {format:'gif',width:513,height:65535})
      for (const data of [Buffer.alloc(0),f.binary,Buffer.from('RIFF')]) await inspect(data,'UNSUPPORTED_MEDIA')
      for (const data of [
        png.subarray(0,8),png.subarray(0,32),Buffer.from(png).fill(0,4,8),
        Buffer.from(png).fill(0,11,12),Buffer.from(png).fill(0,12,16),Buffer.from(png).fill(0,29,33),
        ihdr(0,1),ihdr(1,0),ihdr(0x80000000,1),ihdr(1,0xffffffff),
        ihdr(1,1,3,0),ihdr(1,1,8,1),ihdr(1,1,4,2),ihdr(1,1,16,3),ihdr(1,1,1,4),ihdr(1,1,2,6),
        ihdr(1,1,8,6,1),ihdr(1,1,8,6,0,1),ihdr(1,1,8,6,0,0,2),
        gif.subarray(0,12),Buffer.from(gif).fill(0,6,8),Buffer.from(gif).fill(0,8,10),
        Buffer.from(gif).fill(0xb9,4,5),Buffer.from(gif).fill(0x38,4,5)
      ]) await inspect(data,'INVALID_MEDIA')

      const db=join(f.state,'operations.sqlite')
      const alias=join(dirname(f.files),'media-db-alias')
      linkSync(db,alias)
      for (const [args,code] of [
        [{},'INVALID_INPUT'],[{path:'relative'},'INVALID_INPUT'],[{path,decode:true},'INVALID_INPUT'],
        [{path:f.files},'NOT_FILE'],[{path:join(f.files,'missing')},'ENOENT'],
        [{path:f.sidecarPath},'UNSAFE_PATH'],[{path:db},'PROTECTED_STATE'],[{path:alias},'PROTECTED_STATE']
      ]) {
        const {reply}=await rpc.read(ref,args)
        assert.equal(reply.result.isError,true)
        assert.deepEqual(reply.result.structuredContent,{code})
      }
      await inspect(Buffer.concat([png,f.binary]),{format:'png',width:1,height:1})
      t.diagnostic(JSON.stringify({profile,ref,...rpc.metrics()}))
    } finally { await rpc.close() }
  })
}

// Complete 1x1 grayscale JPEGs generated with ImageMagick, including scan data.
const baselineJpeg=Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/'+
  'wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8Af3//2Q==','base64')
const progressiveJpeg=Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/'+
  'wgALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAABv/aAAgBAQAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBAB'+
  'AAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oACAEBAAAAEP8A/8QAFBAB'+
  'AAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=','base64')

function riffChunk(id,payload) {
  const chunk=Buffer.alloc(8+payload.length+(payload.length%2))
  chunk.write(id,0,'ascii')
  chunk.writeUInt32LE(payload.length,4)
  payload.copy(chunk,8)
  return chunk
}

function pcmWav({channels=1,bitsPerSample=8,frames=1,junkBytes=0}={}) {
  const sampleRate=8000
  const blockAlign=channels*bitsPerSample/8
  const fmt=Buffer.alloc(16)
  fmt.writeUInt16LE(1,0)
  fmt.writeUInt16LE(channels,2)
  fmt.writeUInt32LE(sampleRate,4)
  fmt.writeUInt32LE(sampleRate*blockAlign,8)
  fmt.writeUInt16LE(blockAlign,12)
  fmt.writeUInt16LE(bitsPerSample,14)
  const chunks=[riffChunk('fmt ',fmt)]
  if (junkBytes) chunks.push(riffChunk('JUNK',Buffer.alloc(junkBytes)))
  chunks.push(riffChunk('data',Buffer.alloc(frames*blockAlign,bitsPerSample===8?128:0)))
  return riffChunk('RIFF',Buffer.concat([Buffer.from('WAVE'),...chunks]))
}

for (const compact of [false,true]) {
  const profile=compact?'compact':'standard'
  const wireBudget=1024
  test(`JPEG and WAV header reads validate real fixtures and file safety (${profile})`,async t=>{
    const f=fixture(t)
    const rpc=connect(f.state,compact)
    const jpegRef='host.media.jpeg', wavRef='host.media.wav'
    const jpegPath=join(f.files,'sample.jpg'), wavPath=join(f.files,'sample.wav')
    const db=join(f.state,'operations.sqlite'), alias=join(f.files,'media-state-alias')

    async function read(ref,args,expected) {
      const packet=await rpc.read(ref,args,{maxResponseBytes:wireBudget})
      assert.ok(packet.bytes<=wireBudget)
      if (typeof expected==='string') {
        assert.equal(packet.reply.result?.isError,true,ref)
        assert.deepEqual(packet.reply.result.structuredContent,{code:expected},ref)
        assert.deepEqual(JSON.parse(packet.reply.result.content[0].text),{code:expected},ref)
      } else assert.deepEqual(result(packet),expected,ref)
    }

    async function inspect(ref,path,data,expected) {
      writeFileSync(path,data)
      await read(ref,{path},expected)
      assert.deepEqual(readFileSync(path),data)
    }

    try {
      await rpc.initialize()
      linkSync(db,alias)
      for (const [ref,path] of [[jpegRef,jpegPath],[wavRef,wavPath]]) {
        const schema=result(await rpc.describe(ref))
        assert.equal(schema.readOnly,true)
        assert.equal(schema.handler,ref.slice('host.'.length))
        assert.deepEqual(schema.inputSchema.required,['path'])
        assert.deepEqual(Object.keys(schema.inputSchema.properties),['path'])
        for (const [args,code] of [
          [{},'INVALID_INPUT'],[{path:'relative'},'INVALID_INPUT'],[{path,decode:true},'INVALID_INPUT'],
          [{path:f.files},'NOT_FILE'],[{path:join(f.files,'missing')},'ENOENT'],[{path:f.sidecarPath},'UNSAFE_PATH'],
          [{path:db},'PROTECTED_STATE'],[{path:alias},'PROTECTED_STATE']
        ]) await read(ref,args,code)
      }

      const jpeg={format:'jpeg',width:1,height:1,progressive:false}
      const sof=baselineJpeg.indexOf(Buffer.from([0xff,0xc0]))
      assert.ok(sof>=0)
      const extended=Buffer.from(baselineJpeg)
      extended[sof+1]=0xc1
      await inspect(jpegRef,jpegPath,baselineJpeg,jpeg)
      await inspect(jpegRef,jpegPath,extended,jpeg)
      await inspect(jpegRef,jpegPath,progressiveJpeg,{...jpeg,progressive:true})
      await inspect(jpegRef,jpegPath,pcmWav(),'UNSUPPORTED_MEDIA')
      const appSegment=Buffer.alloc(65_537)
      appSegment.set([0xff,0xe1,0xff,0xff])
      const lateFrame=Buffer.concat([baselineJpeg.subarray(0,2),...Array(4).fill(appSegment),baselineJpeg.subarray(2)])
      for (const malformed of [baselineJpeg.subarray(0,sof+9),Buffer.from(baselineJpeg).fill(0,sof+7,sof+9),lateFrame]) {
        await inspect(jpegRef,jpegPath,malformed,'INVALID_MEDIA')
      }

      const wav={format:'wav',channels:1,sampleRate:8000,bitsPerSample:8,dataBytes:1}
      const mono=pcmWav()
      await inspect(wavRef,wavPath,mono,wav)
      const largeAudioBytes=256*1024+1
      await inspect(wavRef,wavPath,pcmWav({frames:largeAudioBytes}),{...wav,dataBytes:largeAudioBytes})
      for (const bitsPerSample of [16,24,32]) {
        const channels=2, frames=3
        await inspect(wavRef,wavPath,pcmWav({channels,bitsPerSample,frames,junkBytes:1}),
          {...wav,channels,bitsPerSample,dataBytes:frames*channels*bitsPerSample/8})
      }
      await inspect(wavRef,wavPath,baselineJpeg,'UNSUPPORTED_MEDIA')
      const unsupportedCodec=Buffer.from(mono)
      unsupportedCodec.writeUInt16LE(6,20) // A-law with the same 8-bit sample layout.
      await inspect(wavRef,wavPath,unsupportedCodec,'UNSUPPORTED_MEDIA')
      const badByteRate=Buffer.from(mono)
      badByteRate.writeUInt32LE(1,28)
      const badAlignment=pcmWav({bitsPerSample:16})
      badAlignment.writeUInt32LE(1,40) // Leave the physical chunk size unchanged via the required pad.
      for (const malformed of [mono.subarray(0,-1),badByteRate,badAlignment,pcmWav({junkBytes:256*1024})]) {
        await inspect(wavRef,wavPath,malformed,'INVALID_MEDIA')
      }
    } finally { await rpc.close() }
  })

  test(`network.list pages the local snapshot within the wire budget (${profile})`,async t=>{
    const {constants,networkInterfaces}=await import('node:os')
    const {isIP}=await import('node:net')
    const f=fixture(t)
    const rpc=connect(f.state,compact)
    const ref='host.network.list'
    const snapshot=()=>Object.entries(networkInterfaces()).flatMap(([name,addresses])=>
      addresses.map(({address,family,internal})=>({address,family,internal,name})))
    const snapshotKey=rows=>JSON.stringify(rows.map(row=>JSON.stringify(row)).sort())

    // A busted response can include private data. Keep assertion diagnostics value-free.
    async function networkRequest(call) {
      try { return await call() }
      catch { assert.fail('network.list request failed before a valid stdio reply') }
    }

    function unpack(packet,isError=false) {
      const response=packet.reply.result
      assert.ok(response && !!response.isError===isError,'unexpected network.list response status')
      let text
      try { text=JSON.parse(response.content[0].text) }
      catch { assert.fail('network.list text content is invalid') }
      assert.ok(JSON.stringify(text)===JSON.stringify(response.structuredContent),
        'network.list text and structured results differ')
      return response.structuredContent
    }

    async function page(offset,limit) {
      const packet=await networkRequest(()=>rpc.read(ref,{offset,limit},{maxResponseBytes:wireBudget}))
      assert.ok(packet.bytes<=wireBudget,'network.list frame exceeds the wire budget')
      const value=unpack(packet)
      assert.ok(value && Object.keys(value).sort().join(',')==='items,nextOffset','unexpected network page fields')
      assert.ok(Array.isArray(value.items) && value.items.length<=limit,'invalid network page size')
      assert.ok(value.nextOffset===null || (value.items.length>0 && value.nextOffset===offset+value.items.length),
        'network pagination failed to advance by the returned row count')
      return value
    }

    async function refusal(args,code) {
      const packet=await networkRequest(()=>rpc.read(ref,args,{maxResponseBytes:wireBudget}))
      assert.ok(packet.bytes<=wireBudget,'network.list error frame exceeds the wire budget')
      assert.ok(JSON.stringify(unpack(packet,true))===JSON.stringify({code}),`expected network.list error ${code}`)
    }

    try {
      await networkRequest(()=>rpc.initialize())
      const schema=unpack(await networkRequest(()=>rpc.describe(ref)))
      assert.ok(schema?.handler==='network.list' && schema.readOnly===true,'network.list must describe a read-only handler')
      for (const args of [{offset:-1},{offset:1_000_001},{limit:0},{limit:101},{extra:true}]) {
        await refusal(args,'INVALID_INPUT')
      }

      let before
      try { before=snapshotKey(snapshot()) }
      catch (error) {
        assert.ok(process.platform==='linux' && error.code==='ERR_SYSTEM_ERROR' &&
          error.syscall==='uv_interface_addresses' &&
          [constants.errno.EPERM,constants.errno.EACCES].includes(Math.abs(error.errno)),
          'local interface snapshot failed unexpectedly')
        await refusal({offset:0,limit:100},'ACCESS_DENIED')
        return
      }
      const single=await page(0,1)
      const rows=[]
      let offset=0
      do {
        const value=await page(offset,100)
        rows.push(...value.items)
        offset=value.nextOffset
      } while (offset!==null)
      const after=snapshotKey(snapshot())
      let previous
      for (const row of rows) {
        assert.ok(row && Object.keys(row).sort().join(',')==='address,family,internal,name','unexpected network row fields')
        assert.ok(typeof row.name==='string' && row.name.length>0 && typeof row.internal==='boolean',
          'network row has an invalid name or internal flag')
        assert.ok(typeof row.address==='string' && (row.family==='IPv4' || row.family==='IPv6'),
          'network row has an invalid address or family')
        assert.ok(isIP(row.address.split('%')[0])===(row.family==='IPv4'?4:6),'address must match its IP family')
        assert.ok(!previous || previous.name<row.name || (previous.name===row.name && previous.address<=row.address),
          'network rows must sort by ordinal name and address')
        previous=row
      }
      if (before===after) {
        const publicRows=rows.map(({address,family,internal,name})=>({address,family,internal,name}))
        assert.ok(snapshotKey(publicRows)===before,'network rows differ from the unchanged local snapshot')
        const firstRows=single.items.map(({address,family,internal,name})=>({address,family,internal,name}))
        assert.ok(snapshotKey(firstRows)===snapshotKey(publicRows.slice(0,1)),'limit=1 must return the first row')
        assert.ok(single.nextOffset===(rows.length>1?1:null),'limit=1 returned an invalid continuation')
      }
      const tail=await page(1_000_000,1)
      assert.ok(tail.items.length===0 && tail.nextOffset===null,'offset past the local snapshot must return an empty page')
    } finally { await networkRequest(()=>rpc.close()) }
  })
}

// A protocol or subprocess failure must never print request bodies, file bytes or stderr.
async function transferExchange(label,action) {
  try { return await action() }
  catch { assert.fail(label+' exchange failed') }
}

function transferResult({reply},label,error) {
  const response=reply.result
  assert.ok(response && !!response.isError===!!error,label+' returned an unexpected status')
  let text
  try { text=JSON.parse(response.content[0].text) }
  catch { assert.fail(label+' returned invalid text content') }
  const data=response.structuredContent
  assert.ok(isDeepStrictEqual(text,data),label+' returned inconsistent result content')
  if (error) assert.ok(isDeepStrictEqual(data,{code:error}),label+' did not return '+error)
  return data
}

async function transferWorker(state,compact,machineName,use) {
  const rpc=connect(state,compact,machineName)
  try {
    await transferExchange('initialize '+machineName,()=>rpc.initialize())
    await use(rpc)
  } finally { await transferExchange('close '+machineName,()=>rpc.close()) }
}

for (const compact of [false,true]) {
  const profile=compact?'compact':'standard'
  test(`binary transfer resumes source reads and replays destination receipts via stdio (${profile})`,{timeout:40_000},async t=>{
    const source=fixture(t), destination=fixture(t)
    const sourceMachine='Fixture-Source', destinationMachine='Fixture-Destination'
    const path=destination.binaryPath
    const original=Buffer.from([0xff,0,0x88,7,0x80])
    const changed=Buffer.from([0x80,22,0])
    writeFileSync(path,original)
    const stageRef='host.file.stage_binary'
    const stageOperationId='stage-binary'
    const parts=[]
    let sourceHash, offset=0

    async function invoke(label,action,error) {
      return transferResult(await transferExchange(label,action),label,error)
    }

    const hash=(rpc,path)=>invoke('file.hash',()=>rpc.read('host.file.hash',{path}))
    const stageFolders=()=>readdirSync(destination.files).filter(name=>/^\.twin-[a-f0-9]{32}$/.test(name))

    async function readPage(rpc) {
      assert.ok(parts.length<32,'source read exceeded the fixture page limit')
      const packet=await transferExchange('source read',()=>rpc.read('host.file.read',{
        path:source.binaryPath,offset,length:65_536,encoding:'base64'
      },{maxResponseBytes:responseBudget}))
      assert.ok(packet.bytes<=responseBudget,'source read exceeded the wire budget')
      const page=transferResult(packet,'source read')
      assert.ok(page && page.size===sourceHash.size && page.offset===offset && page.encoding==='base64' &&
        Number.isSafeInteger(page.bytes) && page.bytes>0 && offset+page.bytes<=sourceHash.size &&
        typeof page.data==='string','invalid source page metadata')
      const decoded=Buffer.from(page.data,'base64')
      assert.ok(decoded.length===page.bytes && decoded.toString('base64')===page.data,'invalid source page bytes')
      parts.push(decoded)
      offset+=decoded.length
      assert.ok(page.eof===(offset===sourceHash.size),'invalid source end-of-file flag')
    }

    await transferWorker(source.state,compact,sourceMachine,async rpc=>{
      sourceHash=await hash(rpc,source.binaryPath)
      assert.ok(isDeepStrictEqual(sourceHash,{size:source.binary.length,sha256:sha256(source.binary)}),
        'source hash did not match the fixture')
      await readPage(rpc)
      assert.ok(offset>0 && offset<sourceHash.size,'source restart must occur before the final page')
    })
    await transferWorker(source.state,compact,sourceMachine,async rpc=>{
      while (offset<sourceHash.size) await readPage(rpc)
      assert.ok(isDeepStrictEqual(await hash(rpc,source.binaryPath),sourceHash),'source changed during paging')
    })
    const received=Buffer.concat(parts)
    assert.ok(received.equals(source.binary) && sha256(received)===sourceHash.sha256,'reassembled source digest mismatch')

    let stageArgs, staged, beforeRestart
    await transferWorker(destination.state,compact,destinationMachine,async rpc=>{
      const initial=await hash(rpc,path)
      assert.ok(isDeepStrictEqual(initial,{sha256:sha256(original),size:original.length}),'incorrect destination hash')
      stageArgs={path,contentBase64:received.toString('base64'),expectedSha256:initial.sha256,sha256:sourceHash.sha256}
      await invoke('protected stage destination',()=>rpc.run(stageRef,{
        ...stageArgs,path:join(destination.state,'operations.sqlite')
      },'protected-destination'),'PROTECTED_STATE')
      await invoke('candidate checksum',()=>rpc.run(stageRef,{...stageArgs,sha256:sha256(changed)},'bad-candidate'),
        'HASH_MISMATCH')
      writeFileSync(path,changed)
      await invoke('stale original checksum',()=>rpc.run(stageRef,stageArgs,'stale-original'),'HASH_MISMATCH')
      assert.ok(readFileSync(path).equals(changed) && stageFolders().length===0,'a rejected stage changed the destination')
      writeFileSync(path,original)

      staged=await invoke('binary stage',()=>rpc.run(stageRef,stageArgs,stageOperationId))
      assert.ok(typeof staged?.stageId==='string' && /^[a-f0-9]{160}$/.test(staged.stageId) && isDeepStrictEqual(staged,{
        stageId:staged.stageId,expectedSha256:initial.sha256,sha256:sourceHash.sha256,bytes:received.length
      }),'binary stage did not return exact receipt metadata')
      beforeRestart=stageFolders()
      assert.ok(readFileSync(path).equals(original) && beforeRestart.length===1,'staging changed the destination or stage count')
    })

    await transferWorker(destination.state,compact,destinationMachine,async rpc=>{
      const status=await invoke('destination receipt status',()=>rpc.read('host.operation.status',{operationId:stageOperationId}))
      assert.ok(status && isDeepStrictEqual(Object.keys(status).sort(),[
        'completedAt','createdAt','operationId','revision','state','target','tool'
      ]) && status.operationId===stageOperationId && status.state==='COMPLETED' &&
        status.tool==='file.stage_binary' && status.target===destinationMachine &&
        typeof status.revision==='string' && /^[a-f0-9]{64}$/.test(status.revision) &&
        [status.createdAt,status.completedAt].every(time=>typeof time==='string' && time.length===24 && Number.isFinite(Date.parse(time))),
        'invalid destination receipt status')

      const retry=()=>rpc.run(stageRef,stageArgs,stageOperationId)
      assert.ok(isDeepStrictEqual(await invoke('stage receipt retry',retry),staged),'restarted worker returned a different receipt')
      await invoke('stage operation ID conflict',()=>rpc.run(stageRef,{
        ...stageArgs,contentBase64:changed.toString('base64'),sha256:sha256(changed)
      },stageOperationId),'OPERATION_CONFLICT')
      assert.ok(isDeepStrictEqual(stageFolders(),beforeRestart) && readFileSync(path).equals(original),
        'retry or conflict changed the staged destination')

      const {stageId,expectedSha256,sha256:appliedSha256}=staged
      const apply=()=>rpc.run('host.file.apply',{path,stageId,expectedSha256,sha256:appliedSha256},'apply-binary')
      const applied=await invoke('apply binary stage',apply)
      assert.ok(isDeepStrictEqual(applied,{sha256:appliedSha256,rolledBack:false}) && readFileSync(path).equals(received),
        'apply did not install the transferred bytes')
      assert.ok(isDeepStrictEqual(await hash(rpc,path),sourceHash),'applied binary hash did not match the source')

      const rollback=await invoke('rollback binary stage',()=>rpc.run('host.file.rollback',{
        path,stageId,expectedSha256:appliedSha256
      },'rollback-binary'))
      assert.ok(isDeepStrictEqual(rollback,{sha256:expectedSha256,rolledBack:true}) && readFileSync(path).equals(original),
        'rollback did not restore the original bytes')
      assert.ok(isDeepStrictEqual(await invoke('late apply receipt retry',apply),applied) && readFileSync(path).equals(original),
        'late apply retry repeated a rolled-back write')

      const discarded=await invoke('discard binary stage',()=>rpc.run('host.file.discard',{path,stageId},'discard-binary'))
      assert.ok(isDeepStrictEqual(discarded,{discarded:true}) && stageFolders().length===0,'discard left a binary stage behind')
      assert.ok(isDeepStrictEqual(await invoke('late stage receipt retry',retry),staged) && stageFolders().length===0 &&
        readFileSync(path).equals(original),'late stage retry repeated a discarded write')
      assert.ok(readFileSync(source.binaryPath).equals(source.binary),'source bytes changed during transfer')
    })
  })
}

// Replace each disposable name once after open, before its descriptor is read.
// This avoids relying on filesystem speed or a timer to land inside a read.
const replaceAfterOpen=`
  import fs from 'node:fs'
  import {join} from 'node:path'
  import {syncBuiltinESMExports} from 'node:module'
  const names=new Set(['hash.bin','range.bin'].map(name=>join(process.cwd(),name)))
  function swap(path) {
    if (!names.delete(path)) return
    fs.renameSync(path,path+'.old')
    fs.renameSync(path+'.next',path)
  }
  const openSync=fs.openSync, open=fs.promises.open
  fs.openSync=(path,...args)=>{
    const fd=openSync(path,...args)
    swap(path)
    return fd
  }
  fs.promises.open=async(path,...args)=>{
    const handle=await open(path,...args)
    swap(path)
    return handle
  }
  syncBuiltinESMExports()
`

for (const compact of [false,true]) {
  const profile=compact?'compact':'standard'
  test(`hash and range reject replaced files then recover via stdio (${profile})`,async t=>{
    const {state,binary}=fixture(t)
    const replacement=Buffer.alloc(binary.length,0xab)
    const rpc=connect(state,compact,machine,replaceAfterOpen)
    try {
      await transferExchange('initialize',()=>rpc.initialize())
      for (const [ref,name] of [['host.file.hash','hash.bin'],['host.file.read','range.bin']]) {
        const path=join(dirname(state),name)
        writeFileSync(path,binary)
        writeFileSync(path+'.next',replacement)
        const args=name==='hash.bin'?{path}:{path,offset:23,length:61,encoding:'base64'}
        const read=()=>transferExchange(ref,()=>rpc.read(ref,args,{maxResponseBytes:2048}))
        const changed=await read()
        assert.ok(changed.bytes<=2048)
        transferResult(changed,ref,'FILE_CHANGED')
        assert.ok(readFileSync(path+'.old').equals(binary))
        const stable=transferResult(await read(),ref)
        const expected=name==='hash.bin'?{size:binary.length,sha256:sha256(replacement)}:
          {offset:23,encoding:'base64',size:binary.length,bytes:61,eof:false,data:replacement.subarray(23,84).toString('base64')}
        assert.ok(isDeepStrictEqual(stable,expected),'retry did not read the replacement')
      }
    } finally { await transferExchange('close',()=>rpc.close()) }
  })
}

test('in-process health read finishes while a direct large hash is in progress',async t=>{
  const {state,binaryPath}=fixture(t)
  const data=Buffer.alloc(8*1024*1024+1,0x58)
  writeFileSync(binaryPath,data)
  const app=createApp({machine,stateDir:state,startJobs:false})
  try {
    const order=[]
    const hash=app.dispatch('capabilities.read',{ref:'host.file.hash',args:{path:binaryPath}})
      .then(value=>{ order.push('hash'); return value })
    // Exercise another event-loop turn. The stdio loop still serves one frame at a time.
    const health=new Promise(resolve=>setImmediate(resolve))
      .then(()=>app.dispatch('capabilities.read',{ref:'host.mcp.heart',args:{}}))
      .then(value=>{ order.push('health'); return value })
    const [digest,observation]=await Promise.all([hash,health])
    assert.equal(observation.machine,machine)
    assert.deepEqual(digest,{size:data.length,sha256:sha256(data)})
    assert.deepEqual(order,['health','hash'])
  } finally { await app.close() }
})
