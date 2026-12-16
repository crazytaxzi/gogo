import test from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../src/app.mjs'
import { Catalog } from '../src/catalog.mjs'

const machine='Atlas-7'
const definition={id:'local.info',title:'Local information',description:'Fixture system reporter',handler:'system.info'}

function fixture(t,compact=false) {
  const root=mkdtempSync(join(tmpdir(),'twin-toolbox-app-'))
  const stateDir=join(root,'state')
  const apps=[]
  t.after(()=>{
    for (const app of apps) app.close()
    rmSync(root,{recursive:true,force:true})
  })
  const open=()=>{
    const app=createApp({stateDir,machine,compact})
    apps.push(app)
    return app
  }
  return {open,root,stateDir}
}

const run=(app,id,args,operationId,target=machine)=>
  app.dispatch('capabilities.run',{ref:'host.'+id,args,operationId,target})
const read=(app,id,args)=>app.dispatch('capabilities.read',{ref:'host.'+id,args})
const select=(id,expectedRevision,args)=>({id,expectedRevision,args})
const enablement=(manifest,ids,enabled)=>manifest.split('\n').map(line=>{
  const entry=line.replace(/^# /,'')
  return ids.includes(JSON.parse(entry).id)?(enabled?'':'# ')+entry:line
}).join('\n')

test('guarded editor previews drafts and tests only the exact active installed revision',async t=>{
  const {open,root}=fixture(t,true)
  const app=open()
  const {toolbox}=app
  assert.deepEqual(Object.keys(toolbox).sort(),['diff','export','handlers','inspect','previewImport','test'])
  const handler=toolbox.handlers().find(item=>item.id==='system.info')
  assert.equal(handler.readOnly,true)
  handler.inputSchema.properties.script={type:'string'}
  assert.deepEqual(toolbox.handlers().find(item=>item.id===handler.id).inputSchema.properties,{})
  assert.ok(toolbox.handlers().every(({id})=>!id.startsWith('catalog.')))
  const draft=toolbox.diff({definition})
  assert.equal(draft.beforeRevision,null)
  assert.equal(draft.afterRevision,null)
  assert.deepEqual(draft.changes.find(({field})=>field==='handler'),
    {field:'handler',before:null,after:'system.info'})
  assert.throws(()=>toolbox.diff({definition:{...definition,script:'return 0'}}),{code:'INVALID_INPUT'})
  assert.throws(()=>toolbox.diff({definition:{...definition,handler:'catalog.import'}}),{code:'INVALID_INPUT'})
  assert.throws(()=>toolbox.diff({definition:{...definition,id:'catalog.import'}}),{code:'PROTECTED_TOOL'})
  const call=(id,method,params)=>app.handle({jsonrpc:'2.0',id,method,params})
  await call(1,'initialize',{protocolVersion:'2025-11-25',clientInfo:{name:'fixture',version:'1'},capabilities:{}})
  await app.handle({jsonrpc:'2.0',method:'notifications/initialized'})
  const mutate=(id,ref,args)=>call(id,'tools/call',{name:'capabilities.define',arguments:{mode:'run',
    target:machine,operationId:'edit-'+id,ref:'host.'+ref,args}})
  const created=(await mutate(2,'catalog.create',definition)).result.structuredContent
  assert.equal(created.id,definition.id)
  assert.equal((await toolbox.test(select(created.id,created.revision,{}))).result.machine,machine)
  await assert.rejects(toolbox.test(select(created.id,created.revision,{script:'return 0'})),{code:'INVALID_INPUT'})

  const changed={...definition,title:'Fixture file reader',handler:'file.read'}
  const edited=(await mutate(3,'catalog.edit',{...changed,expectedRevision:created.revision})).result.structuredContent
  const historic=toolbox.inspect({id:edited.id,revision:created.revision,limit:1})
  assert.equal(historic.current.revision,edited.revision)
  assert.equal(historic.selected.handler,'system.info')
  assert.deepEqual(historic.revisions.map(({revision})=>revision),[edited.revision])
  assert.deepEqual(toolbox.inspect({id:edited.id,offset:historic.nextOffset,limit:1}).revisions
    .map(({revision})=>revision),[created.revision])
  assert.deepEqual(toolbox.diff({id:edited.id,beforeRevision:created.revision,afterRevision:edited.revision})
    .changes.find(({field})=>field==='handler'),{field:'handler',before:'system.info',after:'file.read'})
  await assert.rejects(toolbox.test(select(edited.id,created.revision,{})),{code:'STALE_REVISION'})
  const path=join(root,'fixture.txt')
  writeFileSync(path,'unguessable fixture text')
  assert.equal((await toolbox.test(select(edited.id,edited.revision,{path,length:11}))).result.data,'unguessable')
  app.close()
  assert.throws(()=>toolbox.handlers(),{code:'CLOSED'})
  await assert.rejects(toolbox.test(select(edited.id,edited.revision,{path})),{code:'CLOSED'})
})

test('manifest preview, failed imports and guarded replay preserve multi-row enablement atomically',async t=>{
  const {open}=fixture(t)
  let app=open()
  const ids=['local.info','local.other']
  for (const id of ids) await run(app,'catalog.create',{...definition,id,title:`voyage ${id}`},'create-'+id.slice(6))
  const {manifest,revision}=app.toolbox.export()
  assert.ok(manifest.split('\n').every(line=>!JSON.parse(line).id.startsWith('catalog.')))
  const disabled=enablement(manifest,ids,false)
  assert.deepEqual(app.toolbox.previewImport({manifest:disabled}),{revision,
    changes:ids.map(id=>({id,before:true,after:false}))})
  const tampered=disabled.replace(/[^\n]+$/,'{"id":"catalog.import","handler":"system.info"}')
  assert.throws(()=>app.toolbox.previewImport({manifest:tampered}),{code:'INVALID_MANIFEST'})
  const invalid={manifest:tampered,expectedRevision:revision}
  for (let retry=0;retry<2;retry++)
    await assert.rejects(run(app,'catalog.import',invalid,'invalid-import'),{code:'INVALID_MANIFEST'})
  assert.equal((await read(app,'operation.status',{operationId:'invalid-import'})).declined,'INVALID_MANIFEST')
  assert.equal(app.toolbox.export().revision,revision)

  const selected=app.toolbox.inspect({id:ids[1]}).current
  await run(app,'catalog.edit',{...definition,id:selected.id,title:'voyage revised',expectedRevision:selected.revision},'edit-other')
  await assert.rejects(run(app,'catalog.import',{manifest:disabled,expectedRevision:revision},'stale-import'),
    {code:'STALE_REVISION'})
  assert.ok(ids.every(id=>app.toolbox.inspect({id}).current.enabled))

  const fresh=app.toolbox.export()
  const args={manifest:enablement(fresh.manifest,ids,false),expectedRevision:fresh.revision}
  await assert.rejects(run(app,'catalog.import',args,'wrong-target','Other_2'),{code:'TARGET_MISMATCH'})
  await assert.rejects(read(app,'catalog.import',args),{code:'READ_ONLY_REQUIRED'})
  assert.deepEqual(await run(app,'catalog.import',args,'disable-many'),{changed:2})
  assert.ok(ids.every(id=>!app.toolbox.inspect({id}).current.enabled))
  assert.equal((await app.dispatch('capabilities.search',{query:'voyage'})).matches.length,0)
  const disabledRow=app.toolbox.inspect({id:ids[0]}).current
  await assert.rejects(app.toolbox.test(select(disabledRow.id,disabledRow.revision,{})),{code:'TOOL_DISABLED'})
  app.close()
  app=open()
  assert.deepEqual(await run(app,'catalog.import',args,'disable-many'),{changed:2})
  await assert.rejects(run(app,'catalog.import',{...args,manifest:fresh.manifest},'disable-many'),
    {code:'OPERATION_CONFLICT'})
  assert.equal((await read(app,'operation.status',{operationId:'disable-many'})).state,'COMPLETED')
  assert.equal(app.toolbox.inspect({id:ids[0]}).revisions.length,2)

  const restore=app.toolbox.export()
  const restoreArgs={manifest:enablement(restore.manifest,ids,true),expectedRevision:restore.revision}
  assert.deepEqual(await run(app,'catalog.import',restoreArgs,'restore-many'),{changed:2})
  assert.equal((await app.dispatch('capabilities.search',{query:'voyage'})).matches.length,2)
  const live=app.toolbox.inspect({id:ids[0]}).current
  const deleted=await run(app,'catalog.delete',{id:live.id,expectedRevision:live.revision},'delete-one')
  assert.equal(app.toolbox.inspect({id:live.id}).current.deleted,true)
  await assert.rejects(app.toolbox.test(select(live.id,deleted.revision,{})),{code:'TOOL_NOT_FOUND'})
})

test('editor tests cannot invoke writes, management tools or read continuity stores',async t=>{
  const {open,stateDir,root}=fixture(t)
  const app=open()
  const {toolbox}=app
  const protectedFile=join(stateDir,'continuity.sqlite')
  const alias=join(root,'fixture-link.sqlite')
  linkSync(protectedFile,alias)
  const path=join(stateDir,'disposable.txt')
  writeFileSync(path,'original')
  for (const id of ['catalog.import','catalog.create','operation.status','mcp.heart']) {
    assert.throws(()=>toolbox.inspect({id}),{code:'PROTECTED_TOOL'})
    await assert.rejects(toolbox.test(select(id,'a'.repeat(64),{})),{code:'PROTECTED_TOOL'})
  }
  const stage=toolbox.inspect({id:'file.stage'}).current
  const {sha256}=await read(app,'file.hash',{path})
  await assert.rejects(toolbox.test(select(stage.id,stage.revision,{path,content:'changed',expectedSha256:sha256})),
    {code:'READ_ONLY_REQUIRED'})
  assert.equal(readFileSync(path,'utf8'),'original')
  const reader=toolbox.inspect({id:'file.read'}).current
  for (const path of [protectedFile,alias])
    await assert.rejects(toolbox.test(select(reader.id,reader.revision,{path})),{code:'PROTECTED_STATE'})
  const list=toolbox.inspect({id:'directory.list'}).current
  const {result}=await toolbox.test(select(list.id,list.revision,{path:stateDir}))
  assert.deepEqual(result.entries.map(({name})=>name),['disposable.txt'])
  const search=toolbox.inspect({id:'file.search'}).current
  const found=await toolbox.test(select(search.id,search.revision,{path:root,query:'.sqlite'}))
  assert.deepEqual(found.result.matches,[])
})

for (const compact of [false,true]) test('legacy import name keeps its owner revision and a separate import path, compact='+compact,async t=>{
  const {open,stateDir}=fixture(t,compact)
  let app=open()
  const call=(mode,id,args,operationId)=>app.dispatch(compact?'capabilities.define':'capabilities.'+mode,
    {ref:'host.'+id,...compact && {mode},...args && {args},...operationId && {operationId,target:machine}})
  const search=()=>app.dispatch('capabilities.search',{query:'import catalog enablement'})
  const id='catalog.import'
  assert.equal((await call('describe',id)).handler,id)
  assert.equal((await search()).matches[0].ref,'host.'+id)
  const original=app.toolbox.export()
  const shortcut={manifest:original.manifest,expectedRevision:original.revision}
  assert.deepEqual(await call('run',id,shortcut,'old-shortcut'),{changed:0})
  const {items}=await call('read','catalog.list',{limit:50})
  const schema=(await call('describe','system.info')).inputSchema
  app.close()

  // Simulate the graph an earlier worker accepted before this local shortcut existed.
  const catalog=new Catalog(join(stateDir,'catalog.sqlite'),machine,items.map(({handler})=>handler))
  const prior={...definition,id,title:'Existing owner tool'}
  const row=catalog.put({...prior,inputSchema:schema})
  catalog.close()
  app=open()
  assert.deepEqual(app.toolbox.inspect({id}).current,row)
  assert.equal((await call('describe',id)).handler,'system.info')
  assert.equal((await call('read',id,{})).machine,machine)
  assert.equal((await search()).matches.length,0)
  assert.deepEqual(await call('run',id,shortcut,'old-shortcut'),{changed:0})
  const edited=await call('run','catalog.edit',{...prior,title:'Updated owner tool',expectedRevision:row.revision},'update-owner')
  assert.deepEqual(app.toolbox.inspect({id,revision:row.revision}).selected,row)
  assert.equal(edited.handler,'system.info')
  const {inputSchema}=await call('describe','catalog.edit')
  assert.deepEqual(inputSchema.oneOf[1].required,['action','manifest','expectedRevision'])

  const before=app.toolbox.export()
  const tagged={action:'import',manifest:enablement(before.manifest,[id],false),expectedRevision:before.revision}
  assert.deepEqual(app.toolbox.previewImport({manifest:tagged.manifest}).changes,[{id,before:true,after:false}])
  assert.deepEqual(await call('run','catalog.edit',tagged,'tagged-import'),{changed:1})
  const disabled=app.toolbox.inspect({id}).current
  assert.equal(disabled.enabled,false)
  assert.equal((await call('read','operation.status',{operationId:'tagged-import'})).tool,'catalog.edit')
  await call('run','catalog.delete',{id,expectedRevision:disabled.revision},'delete-owner')
  await assert.rejects(call('describe',id),{code:'TOOL_NOT_FOUND'})
  assert.deepEqual(await call('run','catalog.edit',tagged,'tagged-import'),{changed:1})
  assert.equal(app.toolbox.inspect({id}).current.deleted,true)
})
