import test from 'node:test'
import assert from 'node:assert/strict'
import { isIP } from 'node:net'
import os from 'node:os'
import { tools } from '../src/tools.mjs'

const network=tools.find(tool=>tool.id==='network.list')
const byteLength=data=>Buffer.byteLength(JSON.stringify(data))
const permissionErrnos=[os.constants.errno.EPERM,os.constants.errno.EACCES]

test('network.list returns the local snapshot with only the four public fields',async t=>{
  assert.equal(network.readOnly,true)
  let interfaces
  try { interfaces=os.networkInterfaces() }
  catch (error) {
    if (process.platform!=='linux' || error.code!=='ERR_SYSTEM_ERROR' ||
      error.syscall!=='uv_interface_addresses' ||
      !permissionErrnos.includes(Math.abs(error.errno))) throw error
    await assert.rejects(network.invoke({}),{code:'ACCESS_DENIED',message:'ACCESS_DENIED'})
    t.skip('Linux executor denied the local interface query')
    return
  }
  const expected=Object.entries(interfaces).flatMap(([name,addresses])=>
    addresses.map(({address,family,internal})=>({name,address,family,internal})))
  const rows=[]
  let offset=0
  do {
    const page=await network.invoke({offset,limit:100})
    rows.push(...page.items)
    assert.ok(page.nextOffset===null || (page.items.length>0 && page.nextOffset===offset+page.items.length))
    offset=page.nextOffset
  } while (offset!==null)

  assert.equal(rows.length,expected.length)
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(),['address','family','internal','name'])
    assert.ok(row.family==='IPv4' || row.family==='IPv6','address family is IPv4 or IPv6')
    assert.equal(isIP(row.address.split('%')[0]),row.family==='IPv4'?4:6)
    const index=expected.findIndex(entry=>Object.keys(entry).every(key=>row[key]===entry[key]))
    assert.ok(index>=0,'row matches an actual local interface')
    expected.splice(index,1)
  }
})

test('network.list maps enumeration permission errors to ACCESS_DENIED',async t=>{
  let details
  t.mock.method(os,'networkInterfaces',()=>{
    throw Object.assign(new Error('private provider details'),details)
  })

  details={code:'EPERM'}
  await assert.rejects(network.invoke({}),{code:'ACCESS_DENIED',message:'ACCESS_DENIED'})
  details={code:'ERR_SYSTEM_ERROR',info:{code:'EACCES'}}
  await assert.rejects(network.invoke({}),{code:'ACCESS_DENIED',message:'ACCESS_DENIED'})
  details={code:'ERR_SYSTEM_ERROR',info:{code:'EINVAL'}}
  await assert.rejects(network.invoke({}),{code:'ERR_SYSTEM_ERROR',message:'ERR_SYSTEM_ERROR'})
})

test('network.list recognizes Linux permission errno with either sign',{skip:process.platform!=='linux'},async t=>{
  let errno
  t.mock.method(os,'networkInterfaces',()=>{
    throw Object.assign(new Error('private provider details'),{
      code:'ERR_SYSTEM_ERROR',syscall:'uv_interface_addresses',errno
    })
  })

  for (const permissionErrno of permissionErrnos) {
    errno=permissionErrno
    await assert.rejects(network.invoke({}),{code:'ACCESS_DENIED',message:'ACCESS_DENIED'})
    errno=-permissionErrno
    await assert.rejects(network.invoke({}),{code:'ACCESS_DENIED',message:'ACCESS_DENIED'})
  }
  errno=os.constants.errno.EINVAL
  await assert.rejects(network.invoke({}),{code:'ERR_SYSTEM_ERROR',message:'ERR_SYSTEM_ERROR'})
})

test('network.list sorts by ordinal name and address, paginates, and omits private fields',async t=>{
  const v4={address:'192.0.2.9',family:'IPv4',internal:false,mac:'de:ad:be:ef:00:00',
    netmask:'255.255.255.0',cidr:'192.0.2.9/24'}
  const v6={address:'2001:db8::1',family:'IPv6',internal:false,mac:v4.mac,scopeid:9}
  let interfaces={'ä':[v6],eth2:[v4],eth10:[v6,v4,{...v4,address:'192.0.2.10'}],Loop:[{...v4,internal:true}]}
  t.mock.method(os,'networkInterfaces',()=>interfaces)

  const first=await network.invoke({limit:2})
  assert.deepEqual(first,{items:[
    {name:'Loop',address:'192.0.2.9',family:'IPv4',internal:true},
    {name:'eth10',address:'192.0.2.10',family:'IPv4',internal:false}
  ],nextOffset:2})
  const tail=await network.invoke({offset:first.nextOffset})
  assert.deepEqual(tail,{items:[
    {name:'eth10',address:'192.0.2.9',family:'IPv4',internal:false},
    {name:'eth10',address:'2001:db8::1',family:'IPv6',internal:false},
    {name:'eth2',address:'192.0.2.9',family:'IPv4',internal:false},
    {name:'ä',address:'2001:db8::1',family:'IPv6',internal:false}
  ],nextOffset:null})

  interfaces=Object.fromEntries(Object.entries(interfaces).reverse().map(([name,rows])=>[name,rows.toReversed()]))
  assert.deepEqual(await network.invoke({}),{items:[...first.items,...tail.items],nextOffset:null})
  assert.deepEqual(await network.invoke({offset:6}),{items:[],nextOffset:null})
  assert.deepEqual(await network.invoke({offset:1000000}),{items:[],nextOffset:null})
})

test('network.list uses inventory paging bounds and validates input before reading',async t=>{
  const snapshot=t.mock.method(os,'networkInterfaces',()=>({adapter:Array.from({length:101},(_,index)=>
    ({address:`192.0.2.${index+1}`,family:'IPv4',internal:false}))}))

  for (const args of [{offset:-1},{offset:1.5},{offset:1000001},{offset:'0'},{limit:0},
    {limit:101},{limit:1.5},{limit:null},{extra:true},null,[]]) {
    await assert.rejects(network.invoke(args),{code:'INVALID_INPUT'})
  }
  assert.equal(snapshot.mock.callCount(),0)

  const defaultPage=await network.invoke({})
  assert.equal(defaultPage.items.length,25)
  assert.equal(defaultPage.nextOffset,25)
  const maxPage=await network.invoke({limit:100})
  assert.equal(maxPage.items.length,100)
  assert.equal(maxPage.nextOffset,100)
  const last=await network.invoke({offset:100})
  assert.equal(last.items.length,1)
  assert.equal(last.nextOffset,null)
})

test('network.list returns the largest prefix fitting the response budget',async t=>{
  t.mock.method(os,'networkInterfaces',()=>({adapter:Array.from({length:8},(_,index)=>
    ({address:`192.0.2.${index+1}`,family:'IPv4',internal:false}))}))

  const args={offset:2,limit:6}
  const full=await network.invoke(args)
  assert.deepEqual(await network.invoke(args,{fitsResponse:result=>byteLength(result)<=byteLength(full)}),full)

  const expected={items:full.items.slice(0,3),nextOffset:5}
  const page=await network.invoke(args,{fitsResponse:result=>byteLength(result)<=byteLength(expected)})
  assert.deepEqual(page,expected)
  assert.deepEqual(await network.invoke({offset:page.nextOffset}),{items:full.items.slice(3),nextOffset:null})

  await assert.rejects(network.invoke(args,{fitsResponse:()=>false}),{code:'RESULT_TOO_LARGE'})
  await assert.rejects(network.invoke({offset:7},{fitsResponse:()=>false}),{code:'RESULT_TOO_LARGE'})
  await assert.rejects(network.invoke({offset:8},{fitsResponse:()=>false}),{code:'RESULT_TOO_LARGE'})
})
