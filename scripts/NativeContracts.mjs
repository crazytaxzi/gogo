import { createHash } from 'node:crypto'
import { types } from 'node:util'

// Native input contracts, version 1. Review every handler and schema change
// before updating these pins. The packaged verifier runs without source imports.
export const nativeContracts=Object.freeze([
  {id:'directory.list',readOnly:true,schemaSha256:'a81f598535e59fa3cf2110464e7ac872a3379011d71d0c290477270cf258e84f'},
  {id:'docker.list',readOnly:true,schemaSha256:'bdbf6d2c11694881d6ce3e19e73e94435d2e75ee2fa32441045ce96bd67f6960'},
  {id:'drive.inspect',readOnly:true,schemaSha256:'0d9ee93188df6813f0b19298e5534dbf32600033c5286ad48107244e6a7b1333'},
  {id:'drive.list',readOnly:true,schemaSha256:'bdbf6d2c11694881d6ce3e19e73e94435d2e75ee2fa32441045ce96bd67f6960'},
  {id:'event.application',readOnly:true,schemaSha256:'bdbf6d2c11694881d6ce3e19e73e94435d2e75ee2fa32441045ce96bd67f6960'},
  {id:'event.system',readOnly:true,schemaSha256:'bdbf6d2c11694881d6ce3e19e73e94435d2e75ee2fa32441045ce96bd67f6960'},
  {id:'file.apply',readOnly:false,schemaSha256:'5864776051bb768f606aac3b10f8935b83e167347fb163f055594220b8bf04d8'},
  {id:'file.assemble_binary',readOnly:false,schemaSha256:'9dc904251dc6467a185412677e146f105a42e1408d096475fb0b92ea93b8c002'},
  {id:'file.create_binary',readOnly:false,schemaSha256:'0f0db402d9408a7e07a1e0c1e27629d32b212dd6e271c5de1b103078b59d87f7'},
  {id:'file.discard',readOnly:false,schemaSha256:'635322b1cc4a2dae6171f2af8419c38660c6cc9eea90015909708d96558bf766'},
  {id:'file.find',readOnly:true,schemaSha256:'b5ba950cb4c1d91df508939458253e44bf7adaab44167ecb33013c68bcdfe263'},
  {id:'file.hash',readOnly:true,schemaSha256:'0d9ee93188df6813f0b19298e5534dbf32600033c5286ad48107244e6a7b1333'},
  {id:'file.inspect',readOnly:true,schemaSha256:'0d9ee93188df6813f0b19298e5534dbf32600033c5286ad48107244e6a7b1333'},
  {id:'file.read',readOnly:true,schemaSha256:'d8034becfb0b122e6a5508f827074993f173fec830bb5a31e364881916ba8296'},
  {id:'file.recover',readOnly:false,schemaSha256:'635322b1cc4a2dae6171f2af8419c38660c6cc9eea90015909708d96558bf766'},
  {id:'file.rollback',readOnly:false,schemaSha256:'0e0ae6164908fecc4b5869bcf772aef0cceadf6797ac18bdae3ab954c360be50'},
  {id:'file.search',readOnly:true,schemaSha256:'87e82e05fbe04f9728b27964a9b28e86c44586daf0c7cee1a134ab1f54f0b6d6'},
  {id:'file.stage',readOnly:false,schemaSha256:'36f722f3e58bb084e0874d2ca51448ef5d3ee835de787f21102ca09ee53a5a2a'},
  {id:'file.stage_binary',readOnly:false,schemaSha256:'64fa8c5ead0bc395bd640461f4ab8c74de337d71283117109b05b508042fb179'},
  {id:'file.stage_binary_parts',readOnly:false,schemaSha256:'10b6f56dcf289055d971877a1e944756ce1e6871dc7571fdc9814297eb4786d2'},
  {id:'git.head',readOnly:true,schemaSha256:'0d9ee93188df6813f0b19298e5534dbf32600033c5286ad48107244e6a7b1333'},
  {id:'git.status',readOnly:true,schemaSha256:'0d9ee93188df6813f0b19298e5534dbf32600033c5286ad48107244e6a7b1333'},
  {id:'log.read',readOnly:true,schemaSha256:'bde2599a7f8e8d8c2f8a2ec678ca45d9672ba7623d51ecea926baffc8bff4a92'},
  {id:'media.inspect',readOnly:true,schemaSha256:'0d9ee93188df6813f0b19298e5534dbf32600033c5286ad48107244e6a7b1333'},
  {id:'media.jpeg',readOnly:true,schemaSha256:'0d9ee93188df6813f0b19298e5534dbf32600033c5286ad48107244e6a7b1333'},
  {id:'media.wav',readOnly:true,schemaSha256:'0d9ee93188df6813f0b19298e5534dbf32600033c5286ad48107244e6a7b1333'},
  {id:'network.list',readOnly:true,schemaSha256:'bdbf6d2c11694881d6ce3e19e73e94435d2e75ee2fa32441045ce96bd67f6960'},
  {id:'process.inspect',readOnly:true,schemaSha256:'b337ef47046457f771e2d9562da61ea05c9b0d49650b45014aae33c669235acb'},
  {id:'process.stop',readOnly:false,schemaSha256:'ca18012a8bbb22aa1455a1ba6923989fb328f51802c29e1e08422f500bb839a4'},
  {id:'process.list',readOnly:true,schemaSha256:'bdbf6d2c11694881d6ce3e19e73e94435d2e75ee2fa32441045ce96bd67f6960'},
  {id:'service.inspect',readOnly:true,schemaSha256:'0a5163ea749be9b504238930827f7b1aa159a1be21e559736dcd0bd742b73c90'},
  {id:'service.list',readOnly:true,schemaSha256:'bdbf6d2c11694881d6ce3e19e73e94435d2e75ee2fa32441045ce96bd67f6960'},
  {id:'system.info',readOnly:true,schemaSha256:'d746974fa9afd5e951f76f9af38954b0ad7f436f2120dc974da65e5ee39f856f'},
  {id:'web.status',readOnly:true,schemaSha256:'d746974fa9afd5e951f76f9af38954b0ad7f436f2120dc974da65e5ee39f856f'}
].map(row=>Object.freeze(row)))

function check(ok) {
  if (!ok) throw new Error('NATIVE_CONTRACT_MISMATCH')
}

function plain(value) {
  return value!==null && typeof value==='object' && !types.isProxy(value) &&
    [Object.prototype,null].includes(Object.getPrototypeOf(value))
}

function field(object,key) {
  const descriptor=Object.getOwnPropertyDescriptor(object,key)
  check(descriptor?.enumerable && Object.hasOwn(descriptor,'value'))
  return descriptor.value
}

// Compact UTF-8 JSON with ordinal keys at every depth. Reject values that
// JSON.stringify would silently omit, coerce or replace through a callback.
function canonical(value,parents=new Set()) {
  if (value===null || typeof value==='string' || typeof value==='boolean' ||
      (Number.isFinite(value) && !Object.is(value,-0))) return JSON.stringify(value)
  check(value && typeof value==='object' && !types.isProxy(value) && !parents.has(value))
  const array=Array.isArray(value)
  check(array?Object.getPrototypeOf(value)===Array.prototype:plain(value))
  const keys=Object.keys(value)
  check(Reflect.ownKeys(value).length===keys.length+Number(array))
  if (array) check(keys.length===value.length)
  else keys.sort()
  parents.add(value)
  const children=keys.map((key,index)=>{
    if (array) check(key===String(index))
    const child=canonical(field(value,key),parents)
    return array?child:JSON.stringify(key)+':'+child
  })
  parents.delete(value)
  return array?'['+children.join(',')+']':'{'+children.join(',')+'}'
}

export function assertNativeContracts(rows) {
  check(!types.isProxy(rows) && Array.isArray(rows) && rows.length===nativeContracts.length)
  const remaining=new Map(nativeContracts.map(pin=>[pin.id,pin]))
  for (let i=0;i<rows.length;i++) {
    const row=field(rows,i)
    check(plain(row))
    const id=field(row,'id'), pin=remaining.get(id)
    check(pin && field(row,'handler')===id && field(row,'readOnly')===pin.readOnly)
    const schema=field(row,'inputSchema')
    check(plain(schema) && field(schema,'type')==='object' && field(schema,'additionalProperties')===false &&
      plain(field(schema,'properties')) && Array.isArray(field(schema,'required')))
    check(createHash('sha256').update(canonical(schema),'utf8').digest('hex')===pin.schemaSha256)
    remaining.delete(id)
  }
  check(!remaining.size)
}
