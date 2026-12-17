import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { tools } from '../src/tools.mjs'
import { nativeContracts, assertNativeContracts } from '../scripts/NativeContracts.mjs'

const reject=rows=>assert.throws(()=>assertNativeContracts(rows),{message:'NATIVE_CONTRACT_MISMATCH'})
const rows=()=>tools.map(({id,handler,readOnly,inputSchema})=>({id,handler,readOnly,inputSchema:structuredClone(inputSchema)}))

test('the reviewed registry pins each native handler exactly once',()=>{
  assert.equal(nativeContracts.length,34)
  assert.equal(new Set(nativeContracts.map(pin=>pin.id)).size,34)
  assert.deepEqual(nativeContracts.filter(pin=>!pin.readOnly).map(pin=>pin.id).sort(),[
    'file.apply','file.assemble_binary','file.create_binary','file.discard','file.recover','file.rollback','file.stage','file.stage_binary',
    'file.stage_binary_parts',
    'process.stop'
  ])
  assert.ok(Object.isFrozen(nativeContracts))
  for (const pin of nativeContracts) {
    assert.ok(Object.isFrozen(pin))
    assert.deepEqual(Object.keys(pin).sort(),['id','readOnly','schemaSha256'])
    assert.equal(typeof pin.readOnly,'boolean')
    assert.match(pin.schemaSha256,/^[a-f0-9]{64}$/)
  }
  assertNativeContracts(tools)
})

test('the digest covers the complete compact schema, independently of registry and object key order',()=>{
  // Handwritten canonical input, independent of the serializer under test.
  const schema='{"additionalProperties":false,"properties":{"limit":{"default":25,"maximum":100,"minimum":1,"type":"integer"},'+
    '"offset":{"default":0,"maximum":1000000,"minimum":0,"type":"integer"}},"required":[],"type":"object"}'
  const pin=nativeContracts.find(row=>row.id==='network.list')
  assert.equal(pin.schemaSha256,createHash('sha256').update(schema,'utf8').digest('hex'))
  function reorder(value) {
    if (Array.isArray(value)) return value.map(reorder)
    if (value===null || typeof value!=='object') return value
    return Object.fromEntries(Object.entries(value).reverse().map(([key,item])=>[key,reorder(item)]))
  }
  const descriptions=rows().reverse().map(row=>({...reorder(row),title:'Edited label',available:false,
    reason:'LOCAL_ONLY',target:'Fixture',unavailable(){ throw new Error('must not run') }}))
  assertNativeContracts(descriptions)
})

test('both missing and extra entries fail, including duplicate and equal-count substitutions',()=>{
  const source=rows()
  const extra={...source[0],id:'unreviewed.tool',handler:'unreviewed.tool'}
  reject(source.slice(1))
  reject([...source,extra])
  reject([...source.slice(1),source[1]])
  reject([...source.slice(1),extra])
  reject([{...source[0],handler:source[1].id},...source.slice(1)])
  for (const key of ['id','handler','readOnly','inputSchema']) {
    const copy={...source[0]}
    delete copy[key]
    reject([copy,...source.slice(1)])
  }
  for (const invalid of [null,{},'invalid',Array(source.length),[null,...source.slice(1)]]) reject(invalid)
})

test('every native handler rejects mode changes and both schema broadening and narrowing',()=>{
  const source=rows()
  for (const row of source) {
    row.readOnly=!row.readOnly
    reject(source)
    row.readOnly=!row.readOnly
    const schema=row.inputSchema
    schema.additionalProperties=true
    reject(source)
    schema.additionalProperties=false
    schema.properties.extra={type:'string'}
    reject(source)
    schema.required.push('extra')
    reject(source)
    schema.required.pop()
    delete schema.properties.extra
  }
  assertNativeContracts(source)
})

test('nested schema limits, descriptions and array order are part of the contract',()=>{
  for (const [id,change] of [
    ['file.create_binary',schema=>schema.properties.contentBase64.maxLength++],
    ['file.stage_binary_parts',schema=>schema.properties.size.minimum--],
    ['file.read',schema=>schema.properties.encoding.enum.reverse()],
    ['file.apply',schema=>schema.required.reverse()],
    ['file.find',schema=>delete schema.properties.query],
    ['file.hash',schema=>delete schema.properties.path.description],
    ['log.read',schema=>schema.properties.maxLines.default--]
  ]) {
    const source=rows()
    change(source.find(row=>row.id===id).inputSchema)
    reject(source)
  }
})

test('malformed or lossy schemas fail without running input callbacks',()=>{
  let calls=0
  for (const change of [
    row=>{row.inputSchema=null},
    row=>{row.inputSchema.type='array'},
    row=>{row.inputSchema.required={}},
    row=>{delete row.inputSchema.additionalProperties},
    row=>{row.inputSchema.properties.extra=undefined},
    row=>{row.inputSchema.hidden=row.inputSchema},
    row=>{row.inputSchema.required.metadata=true},
    row=>{row.inputSchema.required.length++},
    row=>{row.inputSchema[Symbol('ignored')]=true},
    row=>{row.inputSchema.toJSON=()=>{calls++}},
    row=>Object.defineProperty(row.inputSchema,'hidden',{value:'private'}),
    row=>Object.defineProperty(row.inputSchema,'properties',{get(){calls++}}),
    row=>Object.defineProperty(row,'handler',{get(){calls++}})
  ]) {
    const source=rows()
    change(source[0])
    reject(source)
  }
  assert.equal(calls,0)
})
