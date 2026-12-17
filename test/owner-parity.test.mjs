import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

const worker = fileURLToPath(new URL('../src/main.mjs',import.meta.url))
const machine = 'Parity-Local'
const legacyVersion = '2025-11-25'
const jobRefs = {submit:'host.job.submit',status:'host.job.status',cancel:'host.job.cancel'}
const modernVersion = '2026-07-28'
const definition = {id:'qa.parity',title:'Parity fixture',description:'Disposable catalog fixture',handler:'system.info'}
const toolRef = 'host.'+definition.id

function openSession(state,compact,modern) {
  const flags = compact ? ['--compact'] : []
  const clientInfo = {name:'parity-'+(compact?'compact':'full')+'-'+(modern?'modern':'legacy'),version:'1.0'}
  const meta = {
    'io.modelcontextprotocol/protocolVersion':modernVersion,
    'io.modelcontextprotocol/clientCapabilities':{},
    'io.modelcontextprotocol/clientInfo':clientInfo
  }
  const child = spawn(process.execPath,[worker,'--machine',machine,'--state',state,...flags],
    {stdio:['pipe','pipe','pipe'],windowsHide:true,timeout:20_000})
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data',chunk=>{stderr += chunk})
  let processError
  child.once('error',error=>{processError=error})
  child.stdin.on('error',error=>{processError ??= error})
  const exited = new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})))
  const lines = createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
  let requestId = 0
  async function request(method,params={}) {
    const id = ++requestId
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params:modern?{...params,_meta:meta}:params})+'\n')
    const {value:line,done} = await lines.next()
    if(done) {
      const exit = await exited
      assert.fail(`Worker ended before ${method} (${exit.code ?? exit.signal}): ${processError?.message ?? stderr.trim()}`)
    }
    const reply = JSON.parse(line)
    assert.equal(reply.id,id)
    assert.equal(reply.jsonrpc,'2.0')
    if(modern && reply.result) assert.equal(reply.result.resultType,'complete')
    return reply
  }
  async function handshake() {
    if(modern) {
      const {result} = await request('server/discover')
      assert.ok(result.supportedVersions.includes(modernVersion))
      return {serverInfo:result._meta['io.modelcontextprotocol/serverInfo'],capabilities:result.capabilities}
    }
    const {result} = await request('initialize',{
      protocolVersion:legacyVersion,capabilities:{},clientInfo
    })
    assert.equal(result.protocolVersion,legacyVersion)
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    return {serverInfo:result.serverInfo,capabilities:result.capabilities}
  }
  function call(mode,args) {
    const define = compact && mode!=='search'
    const name = 'capabilities.'+(define?'define':mode)
    const input = define && mode!=='describe' ? {...args,mode} : args
    return request('tools/call',{name,arguments:input})
  }
  return {handshake,request,call,
    async close() {
      child.stdin.end()
      const {code,signal} = await exited
      assert.equal(signal,null,stderr)
      assert.ifError(processError)
      assert.equal(code,0,stderr)
    }}
}

function value(reply) {
  assert.ok(reply.result && !reply.result.isError,JSON.stringify(reply))
  const {content,structuredContent} = reply.result
  assert.deepEqual(JSON.parse(content[0].text),structuredContent)
  return structuredContent
}
function refused(reply,code) {
  if(typeof code==='number') assert.equal(reply.error?.code,code,JSON.stringify(reply))
  else {
    assert.equal(reply.result?.isError,true,JSON.stringify(reply))
    assert.equal(reply.result.structuredContent?.code,code,JSON.stringify(reply))
  }
}

test('one trusted stdio installation preserves owner authority across profiles and protocol versions',{timeout:60_000},async t=>{
  const dir = mkdtempSync(join(tmpdir(),'twin-owner-parity-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const state = join(dir,'install')
  const path = join(dir,'fixture.txt')
  const content = 'Local owner parity fixture 🧪\n'
  const sha256 = createHash('sha256').update(content).digest('hex')
  writeFileSync(path,content)
  let identity, referenceJobs, previousMutation, submitted, submission
  const publishedSchemas = new Map()
  for(const [index,{compact,modern}] of [
    {compact:false,modern:false},
    {compact:true,modern:true},
    {compact:true,modern:false},
    {compact:false,modern:true}
  ].entries()) {
    const rpc = openSession(state,compact,modern)
    const read = async (ref,args={})=>rpc.call('read',{ref,args})
    const describe = async ref=>value(await rpc.call('describe',{ref}))
    const run = async args=>rpc.call('run',args)
    const input = (ref,operationId,args,target=machine)=>({ref,operationId,args,target})
    try {
      const handshake = await rpc.handshake()
      assert.match(handshake.serverInfo.name,new RegExp(machine))
      assert.deepEqual(handshake.capabilities,{tools:{}})
      if(identity) assert.deepEqual(handshake,identity)
      identity = handshake
      const {result:{tools}} = await rpc.request('tools/list')
      const expected = compact?['search','define']:['search','describe','read','run']
      assert.deepEqual(tools.map(tool=>tool.name),expected.map(name=>'capabilities.'+name))
      if(publishedSchemas.has(compact)) assert.deepEqual(tools,publishedSchemas.get(compact))
      publishedSchemas.set(compact,tools)

      const search = value(await rpc.call('search',{query:'job'}))
      assert.equal(search.machine,machine)
      assert.deepEqual(search.matches.map(row=>row.ref).sort(),Object.values(jobRefs).sort())
      const jobs = []
      for(const row of search.matches) {
        const schema = await describe(row.ref)
        assert.equal(row.target,machine)
        assert.equal(row.revision,schema.revision)
        assert.equal(schema.readOnly,row.ref===jobRefs.status)
        assert.deepEqual(schema.controls,jobRefs)
        jobs.push(schema)
      }
      if(referenceJobs) assert.deepEqual(jobs,referenceJobs)
      referenceJobs = jobs

      if(index===0) value(await run(input('host.catalog.create','parity_create',definition)))
      if(previousMutation) {
        const repeated = value(await run(previousMutation.args))
        assert.deepEqual(repeated,previousMutation.result)
        assert.equal((await describe(toolRef)).revision,previousMutation.result.revision)
        const receipt = value(await read('host.operation.status',{operationId:previousMutation.args.operationId}))
        assert.equal(receipt.target,machine)
        assert.equal(receipt.state,'COMPLETED')
      }
      const before = await describe(toolRef)
      const changed = {...definition,title:'Parity change '+index,expectedRevision:before.revision}
      const attempted = input('host.catalog.edit','parity_update_'+index,changed)
      refused(await read(attempted.ref,attempted.args),'READ_ONLY_REQUIRED')
      if(compact) refused(await rpc.call('describe',attempted),-32602)
      refused(await run({...attempted,target:'Parity-Other'}),-32602)
      const remote = await run({...attempted,ref:'remote.catalog.edit',operationId:'parity_remote_'+index})
      refused(remote,'PEER_UNAVAILABLE')
      assert.equal(remote.result.structuredContent.ref,'remote.catalog.edit')
      refused(await run({...attempted,ref:'remote.remote.catalog.edit'}),-32602)
      assert.equal((await describe(toolRef)).revision,before.revision)
      const result = value(await run(attempted))
      assert.notEqual(result.revision,before.revision)
      assert.equal((await describe(toolRef)).revision,result.revision)
      previousMutation = {args:attempted,result}
      const stale = input('host.catalog.edit','parity_stale_'+index,{...changed,title:'Stale rejected '+index})
      refused(await run(stale),'STALE_REVISION')
      const after = await describe(toolRef)
      assert.equal(after.revision,result.revision)
      assert.equal(after.title,changed.title)
      assert.equal(value(await read(toolRef)).machine,machine)

      if(!submission) {
        const hash = await describe('host.file.hash')
        submission = input(jobRefs.submit,'job_parity_submit',{
          ref:'host.file.hash',expectedRevision:hash.revision,args:{path}
        })
        refused(await read(jobRefs.submit,submission.args),'READ_ONLY_REQUIRED')
        submitted = value(await run(submission))
        assert.equal(submitted.state,'QUEUED')
      } else assert.deepEqual(value(await run(submission)),submitted)
      let status = value(await read(jobRefs.status,{jobId:submitted.jobId}))
      const deadline = performance.now()+10_000
      while(performance.now()<deadline && ['QUEUED','RUNNING'].includes(status.state)) {
        await delay(50)
        status = value(await read(jobRefs.status,{jobId:submitted.jobId}))
      }
      assert.equal(status.state,'COMPLETED')
      assert.equal(status.target,machine)
      assert.deepEqual(status.controls,jobRefs)
      assert.equal(status.result.sha256,sha256)
      refused(await read(jobRefs.cancel,{jobId:submitted.jobId}),'READ_ONLY_REQUIRED')
    } finally { await rpc.close() }
  }
})
