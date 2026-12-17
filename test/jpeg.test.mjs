import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tools } from '../src/tools.mjs'

const jpeg=tools.find(tool=>tool.id==='media.jpeg')
const hex=data=>Buffer.from(data,'hex')
const soi=hex('ffd8')
const frame=hex('ffc10011080102ffff03012200021101031101')
const extended={format:'jpeg',width:65535,height:258,progressive:false}

// Complete grayscale JFIFs encoded from a 7x3 gray canvas, sequential and progressive.
const baseline=Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAADAAcBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AJ//Z','base64')
const progressive=Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wgALCAADAAcBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAv/aAAgBAQAAAAEf/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oACAEBAAAAEP8A/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=','base64')

function fixture(t) {
  const dir=fs.mkdtempSync(join(fs.realpathSync(tmpdir()),'twin-jpeg-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}))
  const path=join(dir,'test file 雪.bin')
  function inspect(data) {
    fs.writeFileSync(path,data)
    return jpeg.invoke({path})
  }
  return {dir,path,inspect}
}

function segment(marker,payload) {
  const prefix=Buffer.from([0xff,marker,0,0])
  prefix.writeUInt16BE(payload.length+2,2)
  return Buffer.concat([prefix,payload])
}

test('media.jpeg reads all supported frames and skips embedded images and fill bytes',async t=>{
  const {inspect,path}=fixture(t)
  assert.equal(jpeg.readOnly,true)
  for (const data of [baseline,progressive]) {
    assert.deepEqual(await inspect(data),{format:'jpeg',width:7,height:3,progressive:data===progressive})
    assert.deepEqual(fs.readFileSync(path),data)
  }
  const header=Buffer.concat([soi,segment(0xe1,progressive),hex('fffe0002ffdd00040003ffff'),frame])
  assert.deepEqual(await inspect(header),extended)
  for (let i=2;i<header.length;i++)
    await assert.rejects(inspect(header.subarray(0,i)),{code:'INVALID_MEDIA'})
})

test('media.jpeg separates unsupported data from broken segments and frames',async t=>{
  const {inspect}=fixture(t)
  for (const data of [Buffer.alloc(0),Buffer.from('GIF89a'),hex('89504e47'),
    Buffer.concat([soi,Buffer.from(frame).fill(0xc3,1,2)]),
    Buffer.concat([soi,Buffer.from(frame).fill(12,4,5)])])
    await assert.rejects(inspect(data),{code:'UNSUPPORTED_MEDIA'})
  for (const invalid of ['00','ff00','ffd8','ffd9','ffd0','ffda0002','ff020002','ffe10000',
    'ffe10001','ffe1ffff','ffdd0002','ffc10002','ffc10008080102012300']) {
    await assert.rejects(inspect(Buffer.concat([soi,hex(invalid),frame])),{code:'INVALID_MEDIA'})
  }
  for (const [start,end,value] of [[3,4,16],[5,7,0],[7,9,0],[9,10,2],[13,14,1],[11,12,1],
    [11,12,16],[11,12,0x15],[11,12,0x51],[12,13,4]]) {
    const corrupt=Buffer.from(frame).fill(value,start,end)
    await assert.rejects(inspect(Buffer.concat([soi,corrupt])),{code:'INVALID_MEDIA'})
  }
})

test('media.jpeg requires complete DQT, DHT and DAC tables before a frame',async t=>{
  const {inspect}=fixture(t)
  const tiny=hex('ffc0000b080001000101011100')
  const quant=Buffer.concat([hex('00'),Buffer.alloc(64,1),hex('11'),Buffer.alloc(128,1)])
  const huffman=Buffer.concat([hex('0001'),Buffer.alloc(15),hex('00110002'),Buffer.alloc(14),hex('0011')])
  const arithmetic=hex('00101105')
  const tables=[[0xdb,quant],[0xc4,huffman],[0xcc,arithmetic]]
  assert.deepEqual(await inspect(Buffer.concat([soi,...tables.map(([m,data])=>segment(m,data)),frame])),extended)
  for (const [marker,data] of tables) {
    for (const bad of [Buffer.alloc(0),hex('00'),data.subarray(0,-1),Buffer.concat([data,hex('00')]),
      Buffer.from(data).fill(4,0,1),Buffer.from(data).fill(0x20,0,1)]) {
      await assert.rejects(inspect(Buffer.concat([soi,segment(marker,bad),tiny])),{code:'INVALID_MEDIA'})
    }
  }
  for (const bad of [Buffer.alloc(17),Buffer.concat([hex('00ff02'),Buffer.alloc(14+257)])])
    await assert.rejects(inspect(Buffer.concat([soi,segment(0xc4,bad),tiny])),{code:'INVALID_MEDIA'})
})

test('media.jpeg accepts an exact 256 KiB header and never reads beyond the prefix',async t=>{
  const {inspect}=fixture(t)
  const bound=256*1024
  const largeApp=segment(0xe1,Buffer.alloc(65533))
  const start=Buffer.concat([soi,largeApp,largeApp,largeApp])
  let readBytes=0, highWater=0
  const original=fs.readSync
  t.mock.method(fs,'readSync',(fd,buf,offset,length,position)=>{
    highWater=Math.max(highWater,position+length)
    const count=original(fd,buf,offset,length,position)
    readBytes+=count
    return count
  })
  for (const extra of [0,1]) {
    const last=segment(0xe1,Buffer.alloc(bound-start.length-frame.length-4+extra))
    const input=Buffer.concat([start,last,frame,Buffer.alloc(1024*1024)])
    readBytes=0
    if (extra) await assert.rejects(inspect(input),{code:'INVALID_MEDIA'})
    else assert.deepEqual(await inspect(input),extended)
    assert.ok(highWater<=bound && readBytes<=bound)
  }
})

test('media.jpeg validates paths and refuses a changing file',async t=>{
  const {dir,path,inspect}=fixture(t)
  const reserved=join(dir,'.twin-sidecar')
  fs.writeFileSync(reserved,baseline)
  for (const [args,code] of [[{},'INVALID_INPUT'],[{path:'relative'},'INVALID_INPUT'],
    [{path,decode:true},'INVALID_INPUT'],[{path:dir},'NOT_FILE'],[{path},'ENOENT'],
    [{path:reserved},'UNSAFE_PATH']])
    await assert.rejects(jpeg.invoke(args),{code})
  if (process.platform!=='win32') {
    const link=join(dir,'linked')
    fs.symlinkSync(reserved,link)
    await assert.rejects(jpeg.invoke({path:link}),{code:'UNSAFE_PATH'})
  }
  const original=fs.readSync
  t.mock.method(fs,'readSync',(...args)=>{
    const count=original(...args)
    fs.appendFileSync(path,'changed')
    return count
  })
  await assert.rejects(inspect(baseline),{code:'FILE_CHANGED'})
})
