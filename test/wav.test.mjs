import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tools } from '../src/tools.mjs'

const wav=tools.find(tool=>tool.id==='media.wav')
function fixture(t) {
  const root=fs.mkdtempSync(join(fs.realpathSync(tmpdir()),'twin-wav-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}))
  const path=join(root,'sound.bin')
  return {root,path,inspect(buffer) {
    fs.writeFileSync(path,buffer)
    return wav.invoke({path})
  }}
}

function chunk(id,body) {
  const header=Buffer.alloc(8)
  header.write(id)
  header.writeUInt32LE(body.length,4)
  return Buffer.concat([header,body,Buffer.alloc(body.length%2)])
}
function wave(...chunks) {
  return chunk('RIFF',Buffer.concat([Buffer.from('WAVE'),...chunks]))
}
function pcm(bits=16,channels=2,extension=0) {
  const body=Buffer.alloc(16+extension)
  const align=channels*bits/8
  body.writeUInt16LE(1,0)
  body.writeUInt16LE(channels,2)
  body.writeUInt32LE(48000,4)
  body.writeUInt32LE(48000*align,8)
  body.writeUInt16LE(align,12)
  body.writeUInt16LE(bits,14)
  return chunk('fmt ',body)
}
const data=length=>chunk('data',Buffer.alloc(length,0x80))

test('media.wav returns PCM metadata and skips padded ancillary chunks',async t=>{
  const {inspect}=fixture(t)
  for (const [bitsPerSample,channels] of [[8,1],[16,2],[24,1],[32,2]]) {
    const dataBytes=3*channels*bitsPerSample/8
    const junk=chunk('JUNK',Buffer.from('odd'))
    const buffer=wave(junk,pcm(bitsPerSample,channels),junk,data(dataBytes),junk)
    assert.deepEqual(await inspect(buffer),{format:'wav',channels,sampleRate:48000,bitsPerSample,dataBytes})
  }
  assert.equal((await inspect(wave(pcm(16,2,2),data(0)))).dataBytes,0)
})

test('media.wav distinguishes unsupported formats from malformed PCM',async t=>{
  const {inspect}=fixture(t)
  const other=wave(pcm(),data(4))
  other.write('AVI ',8)
  const float=pcm(32)
  float.writeUInt16LE(3,8)
  for (const buffer of [Buffer.alloc(0),Buffer.from('RIFX'),other,wave(float,data(8)),wave(pcm(64),data(16))])
    await assert.rejects(inspect(buffer),{code:'UNSUPPORTED_MEDIA'})

  for (const [offset,value] of [[10,0],[12,0],[16,123],[20,0],[20,2],[22,0]]) {
    const fmt=pcm()
    if (offset===12 || offset===16) fmt.writeUInt32LE(value,offset)
    else fmt.writeUInt16LE(value,offset)
    await assert.rejects(inspect(wave(fmt,data(4))),{code:'INVALID_MEDIA'})
  }
  const badExtension=pcm(16,2,2)
  badExtension.writeUInt16LE(1,24)
  for (const fmt of [badExtension,pcm(16,2,1),pcm(16,2,4),chunk('fmt ',Buffer.alloc(15))])
    await assert.rejects(inspect(wave(fmt,data(4))),{code:'INVALID_MEDIA'})
})

test('media.wav rejects inconsistent bounds, misplaced chunks and partial frames',async t=>{
  const {inspect}=fixture(t)
  const oversized=data(4)
  oversized.writeUInt32LE(0xffffffff,4)
  const tooSmall=wave(pcm(),data(4))
  tooSmall.writeUInt32LE(36,4)
  for (const buffer of [
    Buffer.from('RIFF'),wave(),wave(pcm()),wave(data(4),pcm()),wave(pcm(),pcm(),data(4)),
    wave(pcm(),data(4),data(4)),wave(pcm(),data(2)),wave(pcm(),oversized),
    wave(pcm(),data(4),Buffer.alloc(6)),wave(pcm(),data(4)).subarray(0,-2),tooSmall
  ]) await assert.rejects(inspect(buffer),{code:'INVALID_MEDIA'})
})

test('media.wav checks zero pads for odd lengths, including the last audio byte',async t=>{
  const {inspect}=fixture(t)
  const badPad=data(1)
  badPad[9]=1
  const badJunk=chunk('JUNK',Buffer.from('x'))
  badJunk[9]=1
  const missing=wave(pcm(8,1),data(1)).subarray(0,-1)
  missing.writeUInt32LE(missing.length-8,4)
  for (const buffer of [missing,wave(pcm(8,1),badPad),wave(badJunk,pcm(),data(4))])
    await assert.rejects(inspect(buffer),{code:'INVALID_MEDIA'})
})

test('media.wav counts skipped chunks towards the 256 KiB limit',async t=>{
  const {inspect}=fixture(t)
  const padded=n=>wave(pcm(),chunk('JUNK',Buffer.alloc(n-52)),data(4))
  assert.equal((await inspect(padded(256*1024))).dataBytes,4)
  await assert.rejects(inspect(padded(256*1024+2)),{code:'INVALID_MEDIA'})
})

test('media.wav never reads sample bytes even in a large file',async t=>{
  const {path}=fixture(t)
  const header=wave(pcm(),data(0)), dataBytes=8*1024*1024
  header.writeUInt32LE(header.length-8+dataBytes,4)
  header.writeUInt32LE(dataBytes,40)
  fs.writeFileSync(path,header)
  fs.truncateSync(path,header.length+dataBytes)
  const read=t.mock.method(fs,'readSync')
  const result=await wav.invoke({path})
  assert.equal(result.dataBytes,dataBytes)
  assert.ok(read.mock.callCount()>0)
  for (const {arguments:[,,,length,position]} of read.mock.calls)
    assert.ok(position+length<=header.length)
})

test('media.wav refuses a file that changes during inspection',async t=>{
  const {path,inspect}=fixture(t)
  const read=fs.readSync
  t.mock.method(fs,'readSync',(...args)=>{
    const count=read(...args)
    fs.appendFileSync(path,'x')
    return count
  },{times:1})
  await assert.rejects(inspect(wave(pcm(),data(4))),{code:'FILE_CHANGED'})
})

test('media.wav uses the read-only path and argument guards',async t=>{
  const {root,path}=fixture(t)
  assert.equal(wav.readOnly,true)
  for (const args of [{},{path:'relative.wav'},{path,extra:1}])
    await assert.rejects(wav.invoke(args),{code:'INVALID_INPUT'})
  await assert.rejects(wav.invoke({path:root}),{code:'NOT_FILE'})
  await assert.rejects(wav.invoke({path:join(root,'.twin-hidden')}),{code:'UNSAFE_PATH'})
})
