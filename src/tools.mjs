import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import { BlockList, isIPv4 } from 'node:net'
import os from 'node:os'
import childProcess from 'node:child_process'
import { dirname, join, normalize, parse, relative, sep, isAbsolute } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { crc32, inflateSync } from 'node:zlib'

const maxEdit = 1024 * 1024
const maxAssembly = 16 * maxEdit
const digest = data => createHash('sha256').update(data).digest('hex')
const random = () => randomBytes(16).toString('hex')
function fail(code) { throw Object.assign(new Error(code), {code}) }

// Only a guard in the read-only preparation phase may finalize a failed write.
export class FileGuardRefusal extends Error {
  constructor(code) { super(code); this.code=code }
}
const guardCodes=new Set(['INVALID_INPUT','UNSAFE_PATH','NOT_FILE','FILE_TOO_LARGE','HASH_MISMATCH',
  'NO_CHANGE','INVALID_UTF8','UNSAFE_STAGE','UNSAFE_TARGET','EEXIST','ENOENT','ENOTDIR','EACCES','EPERM','EBUSY'])

const string = (maxLength, minLength=1) => ({type:'string',minLength,maxLength})
const integer = (maximum,minimum=1) => ({type:'integer',minimum,maximum})
const path = {...string(4096), description:'Absolute local path without symlinks'}
const limit = integer(100)
const logSeverities = ['trace','debug','info','warn','error','fatal']
const logProperties = {
  path,
  contains:{...string(256),description:'Case-sensitive literal substring.'},
  severity:{...string(5),enum:logSeverities},
  maxBytes:{...integer(65536),default:16384},
  maxLines:{...integer(200),default:50},
  cursor:{...string(164),description:'Continuation from the same path, filter and unchanged file.'}
}
const expectedSha256 = {...string(64,64),pattern:'^[0-9a-f]{64}$'}
const processStartedUtc = {...string(28,28),
  pattern:'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{7}Z$'}
const stageId = {...string(160,160),pattern:'^[0-9a-f]{160}$'}

function validate(args,{properties,required},allowMissing) {
  if (!args || typeof args!=='object' || ![Object.prototype,null].includes(Object.getPrototypeOf(args))
      || required.some(k=>!Object.hasOwn(args,k))) fail('INVALID_INPUT')
  for (const [key,value] of Object.entries(args)) {
    if (!Object.hasOwn(properties,key)) fail('INVALID_INPUT')
    const spec=properties[key]
    if (spec.type==='integer') {
      if (!Number.isSafeInteger(value) || value<spec.minimum || value>spec.maximum) fail('INVALID_INPUT')
    } else if (typeof value!=='string' || !value.isWellFormed() || value.length<spec.minLength
      || value.length>spec.maxLength || (spec.pattern && !new RegExp(spec.pattern).test(value))
      || (spec.enum && !spec.enum.includes(value))) fail('INVALID_INPUT')
  }
  if (Object.hasOwn(args,'path')) checkPath(args.path,allowMissing)
}

function checkPath(name,allowMissing) {
  if (!isAbsolute(name) || name.includes('\0') || normalize(name)!==name || /^[/\\]{2}/.test(name))
    fail('INVALID_INPUT')
  if (process.platform==='win32' && (!/^[a-z]:\\/i.test(name) || name.slice(2).includes(':')))
    fail('INVALID_INPUT')
  let current=parse(name).root
  for (const part of name.slice(current.length).split(sep).filter(Boolean)) {
    if (part.startsWith('.twin-') || (process.platform==='win32' && /^\.twin-/i.test(part))) fail('UNSAFE_PATH')
    current=join(current,part)
    if (allowMissing && current===name) continue
    if (fs.lstatSync(current).isSymbolicLink()) fail('UNSAFE_PATH')
    if (process.platform==='win32' && part.includes('~') &&
        /^\.twin-/i.test(parse(fs.realpathSync.native(current)).base)) fail('UNSAFE_PATH')
  }
}

function tool(id,title,description,properties,required,action,readOnly=true) {
  const inputSchema={type:'object',properties,required,additionalProperties:false}
  return {id,title,description,handler:id,inputSchema,readOnly,async invoke(args,context) {
    let perform
    try {
      const creating=createsFile(id)
      if (creating && typeof args?.path==='string') checkCreateName(args.path)
      validate(args,inputSchema,creating || id==='file.discard' || id==='file.recover')
      if (readOnly) return action(args,context)
      // Write handlers prepare synchronously and return the first mutating step.
      if (creating) perform=action(args,context,id)
      else perform=id==='file.stage_binary_parts'?action(args,context):
        ['file.stage','file.stage_binary','file.recover'].includes(id)?action(args,context?.nonce):action(args)
      return perform()
    } catch (err) {
      const code=/^[A-Z][A-Z0-9_]*$/.test(err?.code) ? err.code : 'IO_ERROR'
      const partRefusal=['file.assemble_binary','file.stage_binary_parts'].includes(id) &&
        (code==='PROTECTED_STATE' || code==='FILE_CHANGED')
      if (!readOnly && !perform && (guardCodes.has(code) || partRefusal)) throw new FileGuardRefusal(code)
      fail(code)
    }
  }}
}

function kind(stat) {
  return stat.isFile()?'file':stat.isDirectory()?'directory':stat.isSymbolicLink()?'link':'other'
}
function file(name,action) {
  if (!fs.lstatSync(name).isFile()) fail('NOT_FILE')
  const fd=fs.openSync(name,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const stat=fs.fstatSync(fd)
    if (!stat.isFile()) fail('NOT_FILE')
    return action(fd,stat)
  } finally { fs.closeSync(fd) }
}
function bytes(fd,offset,length) {
  const buf=Buffer.alloc(length)
  let total=0
  while (total<length) {
    const count=fs.readSync(fd,buf,total,length-total,offset+total)
    if (!count) break
    total+=count
  }
  return buf.subarray(0,total)
}
function decode(buf) {
  try { return new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(buf) }
  catch { fail('INVALID_UTF8') }
}
const objectId=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const gitHeadLimit=1024
const packedRefsLimit=1024*1024

function gitText(name,limit,protectedPath,optional=false) {
  const data=gitBytes(name,limit,protectedPath,optional)
  if (data!==undefined) return decode(data)
}

function gitBytes(name,limit,protectedPath,optional=false) {
  function inspect() {
    checkPath(name,true)
    if (protectedPath?.(name)) fail('PROTECTED_STATE')
    const stat=fs.lstatSync(name,{bigint:true})
    if (!stat.isFile() || stat.nlink!==1n || relative(name,fs.realpathSync.native(name))!=='')
      fail('UNSAFE_PATH')
    return stat
  }
  let before
  try { before=inspect() }
  catch (error) {
    if (optional && error.code==='ENOENT') return undefined
    throw error
  }
  if (before.size>BigInt(limit)) fail('GIT_METADATA_TOO_LARGE')
  const same=(left,right)=>left.dev===right.dev && left.ino===right.ino && left.nlink===right.nlink &&
    left.size===right.size && left.ctimeNs===right.ctimeNs && left.mtimeNs===right.mtimeNs
  const fd=fs.openSync(name,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW??0) |
    (fs.constants.O_NONBLOCK??0))
  try {
    const initial=fs.fstatSync(fd,{bigint:true})
    if (!initial.isFile() || !same(before,initial) || !same(initial,inspect())) fail('GIT_METADATA_CHANGED')
    const data=bytes(fd,0,Number(initial.size)+1)
    if (BigInt(data.length)!==initial.size || !same(initial,fs.fstatSync(fd,{bigint:true})) ||
        !same(initial,inspect())) fail('GIT_METADATA_CHANGED')
    return data
  } finally { fs.closeSync(fd) }
}

function validBranch(branch) {
  return branch && Buffer.byteLength(branch)<=128 && !/[\x00-\x20\x7f~^:?*\[\\]/.test(branch) &&
    !branch.includes('..') && !branch.includes('@{') && !branch.endsWith('.') &&
    branch.split('/').every(part=>part && !part.startsWith('.') && !part.endsWith('.lock') &&
      (process.platform!=='win32' || (!part.endsWith('.') &&
        !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part))))
}

function packedBranch(text,ref) {
  let commit
  for (const line of text?.split(/\r?\n/)??[]) {
    if (!line || line.startsWith('#') || line.startsWith('^')) continue
    const space=line.indexOf(' ')
    const candidate=line.slice(0,space)
    if (space<0 || !objectId.test(candidate) || /^0+$/.test(candidate) || !line.slice(space+1))
      fail('GIT_METADATA_INVALID')
    if (line.slice(space+1)===ref) {
      if (commit) fail('GIT_METADATA_INVALID')
      commit=candidate
    }
  }
  return commit
}

function findFile({path,query,maxBytes=16384,limit=50,cursor},{fitsResponse}={}) {
  return file(path,fd=>{
    // Reuse the descriptor and path identity checks used for paged logs.
    function snapshotVersion() {
      try { return currentLog(path,fd) }
      catch (error) {
        if (error.code==='LOG_CHANGED') fail('FILE_CHANGED')
        throw error
      }
    }
    const {version,size}=snapshotVersion()
    const needle=Buffer.from(query)
    const end=Math.max(0,size-needle.length+1)
    const token=(stamp,offset)=>stamp+':'+digest(JSON.stringify(['file.find',path,query,stamp,offset]))+':'+offset
    let start=0
    if (cursor!==undefined) {
      const match=/^([a-f0-9]{64}):[a-f0-9]{64}:([1-9][0-9]{0,15})$/.exec(cursor)
      if (!match || token(match[1],Number(match[2]))!==cursor) fail('INVALID_FIND_CURSOR')
      if (match[1]!==version) fail('FILE_CHANGED')
      start=Number(match[2])
      if (start>=end) fail('INVALID_FIND_CURSOR')
    }

    // Only the suffix needed to finish the last candidate can cross the window.
    const count=Math.min(maxBytes,end-start)
    const length=count?count+needle.length-1:0
    const chunk=bytes(fd,start,length)
    if (chunk.length!==length || snapshotVersion().version!==version) fail('FILE_CHANGED')
    const matches=[]
    for (let i=chunk.indexOf(needle);i>=0;i=chunk.indexOf(needle,i+1)) {
      matches.push(start+i)
      if (matches.length>limit) break
    }

    // Resume at the first omitted match, or after all examined start positions.
    function page(n) {
      const offset=matches[n]??(start+count)
      const eof=offset===end
      return {offsets:matches.slice(0,n),nextCursor:eof?null:token(version,offset),eof}
    }
    const requested=Math.min(limit,matches.length)
    const full=page(requested)
    if (!fitsResponse || fitsResponse(full)) return full
    let low=1,high=requested-1,best
    while (low<=high) {
      const n=Math.floor((low+high)/2), candidate=page(n)
      if (fitsResponse(candidate)) {
        best=candidate
        low=n+1
      } else high=n-1
    }
    if (!best) fail('RESULT_TOO_LARGE')
    return best
  })
}

const pngSignature=Buffer.from('89504e470d0a1a0a','hex')
const pngDepths={0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]}

function inspectMedia({path}) {
  return file(path,fd=>{
    const header=bytes(fd,0,33)
    if (header.subarray(0,4).equals(pngSignature.subarray(0,4))) {
      if (header.length<33 || !header.subarray(0,8).equals(pngSignature) ||
          header.readUInt32BE(8)!==13 || header.toString('latin1',12,16)!=='IHDR' ||
          crc32(header.subarray(12,29))!==header.readUInt32BE(29)) fail('INVALID_MEDIA')
      const width=header.readUInt32BE(16), height=header.readUInt32BE(20)
      if (!width || !height || width>0x7fffffff || height>0x7fffffff ||
          !pngDepths[header[25]]?.includes(header[24]) ||
          header[26]!==0 || header[27]!==0 || header[28]>1) fail('INVALID_MEDIA')
      return {format:'png',width,height}
    }
    if (header.toString('latin1',0,3)==='GIF') {
      if (header.length<13 || !['87a','89a'].includes(header.toString('latin1',3,6))) fail('INVALID_MEDIA')
      const width=header.readUInt16LE(6), height=header.readUInt16LE(8)
      if (!width || !height) fail('INVALID_MEDIA')
      return {format:'gif',width,height}
    }
    fail('UNSUPPORTED_MEDIA')
  })
}

function gitHead({path},{protectedPath}={}) {
  const metadata=join(path,'.git')
  const stat=fs.lstatSync(metadata,{throwIfNoEntry:false})
  if (!stat) fail('GIT_REPOSITORY_NOT_FOUND')
  if (stat.isSymbolicLink()) fail('UNSAFE_PATH')
  if (!stat.isDirectory() || fs.lstatSync(join(metadata,'commondir'),{throwIfNoEntry:false}) ||
      fs.lstatSync(join(metadata,'reftable'),{throwIfNoEntry:false})) fail('GIT_LAYOUT_UNSUPPORTED')
  for (const name of ['objects','refs']) {
    const dir=fs.lstatSync(join(metadata,name),{throwIfNoEntry:false})
    if (dir?.isSymbolicLink()) fail('UNSAFE_PATH')
    if (!dir?.isDirectory()) fail('GIT_LAYOUT_UNSUPPORTED')
  }
  const headPath=join(metadata,'HEAD')
  const readHead=()=>gitText(headPath,gitHeadLimit,protectedPath).replace(/\r?\n$/,'')
  const head=readHead()
  const prefix='ref: refs/heads/'
  let branch=null,commit=head
  if (head.startsWith(prefix)) {
    branch=head.slice(prefix.length)
    if (!validBranch(branch)) fail('GIT_METADATA_INVALID')
    const refPath=join(metadata,'refs','heads',...branch.split('/'))
    const readLoose=()=>gitText(refPath,gitHeadLimit,protectedPath,true)?.replace(/\r?\n$/,'')
    commit=readLoose()
    if (commit===undefined) {
      commit=packedBranch(gitText(join(metadata,'packed-refs'),packedRefsLimit,protectedPath,true),head.slice(5))
      if (readLoose()!==undefined) fail('GIT_METADATA_CHANGED')
    }
    if (readHead()!==head) fail('GIT_METADATA_CHANGED')
  }
  if (commit!==undefined && (!objectId.test(commit) || /^0+$/.test(commit))) fail('GIT_METADATA_INVALID')
  return {state:branch?(commit?'branch':'unborn'):'detached',branch,commit:commit??null,
    objectFormat:commit?(commit.length===40?'sha1':'sha256'):null}
}

const gitExecutable=process.platform==='win32'?'C:\\Program Files\\Git\\cmd\\git.exe':
  process.platform==='linux'?'/usr/bin/git':null
const gitFileLimit=8*1024*1024
const gitSnapshotLimit=32*1024*1024
const gitEntryLimit=4096
const gitSha1=data=>createHash('sha1').update(data).digest()

function gitUnavailable() {
  if (!gitExecutable) return 'GIT_UNAVAILABLE'
  try {
    checkPath(gitExecutable,false)
    if (!fs.lstatSync(gitExecutable).isFile()) return 'GIT_UNAVAILABLE'
    fs.accessSync(gitExecutable,fs.constants.X_OK)
  } catch { return 'GIT_UNAVAILABLE' }
}

// Never feed the owner's configuration to Git, even through a temporary file.
function gitSettings(data) {
  if (data.length>65536) fail('GIT_METADATA_TOO_LARGE')
  let section, subsection
  const settings={filemode:process.platform!=='win32',ignorecase:process.platform==='win32',
    autocrlf:process.platform==='win32'}
  const trackingName=(name,branch=false)=>/^[A-Za-z0-9._/-]{1,128}$/.test(name) &&
    (branch || !name.includes('/')) && validBranch(name) &&
    name.split('/').every(part=>!part.startsWith('-') && !part.endsWith('.') && !/\.lock$/i.test(part))
  for (const raw of decode(data).split(/\r?\n/)) {
    if (/[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]/.test(raw)) fail('GIT_LAYOUT_UNSUPPORTED')
    const line=raw.trim()
    if (line.endsWith('\\')) fail('GIT_LAYOUT_UNSUPPORTED')
    if (!line || /^[#;]/.test(line)) continue
    const header=/^\[(core|user|remote|branch)(?:[ \t]{1,64}"([^"]{1,128})")?\]$/i.exec(line)
    if (header) {
      section=header[1].toLowerCase()
      subsection=header[2]
      if (section==='remote' || section==='branch') {
        if (!subsection || !trackingName(subsection,section==='branch')) fail('GIT_LAYOUT_UNSUPPORTED')
      } else if (subsection) fail('GIT_LAYOUT_UNSUPPORTED')
      continue
    }
    const equals=line.indexOf('=')
    if (equals<1 || !section) fail('GIT_LAYOUT_UNSUPPORTED')
    const key=line.slice(0,equals).trimEnd().toLowerCase(), rawValue=line.slice(equals+1).trimStart()
    // Tracking values are validated and discarded. Never interpret a remote URL
    // or pass it to Git. Subsection names and ref destinations are case-sensitive.
    if (section==='remote') {
      if (key==='url' && rawValue && !/[\s"'#;\\]/.test(rawValue)) continue
      if (key==='fetch' && rawValue==='+refs/heads/*:refs/remotes/'+subsection+'/*') continue
      fail('GIT_LAYOUT_UNSUPPORTED')
    }
    if (section==='branch') {
      if (key==='remote' && trackingName(rawValue)) continue
      if (key==='merge' && rawValue.startsWith('refs/heads/') &&
          trackingName(rawValue.slice('refs/heads/'.length),true)) continue
      fail('GIT_LAYOUT_UNSUPPORTED')
    }
    if (section==='user' && ['name','email'].includes(key)) continue
    if (section!=='core') fail('GIT_LAYOUT_UNSUPPORTED')
    const value=rawValue.toLowerCase()
    if (key==='repositoryformatversion' && value==='0' || key==='bare' && value==='false') continue
    if (key==='autocrlf' && value==='input') { settings.autocrlf=value; continue }
    if (!['true','false'].includes(value)) fail('GIT_LAYOUT_UNSUPPORTED')
    if (Object.hasOwn(settings,key)) settings[key]=value
    else if (!['logallrefupdates','symlinks'].includes(key)) fail('GIT_LAYOUT_UNSUPPORTED')
  }
  return '[core]\n'+Object.entries(settings).map(([key,value])=>key+'='+value+'\n').join('')
}

function gitComponent(name) {
  if (Buffer.byteLength(name)>255) fail('GIT_METADATA_TOO_LARGE')
  if (/^\.twin-/i.test(name)) fail('UNSAFE_PATH')
  if (!name || name==='.' || name==='..' || /[\\/:\0]/.test(name) ||
      /^(?:\.git|\.gitmodules|\.gitattributes|git~[0-9]+)[ .]*$/i.test(name) ||
      (process.platform==='win32' && (/[. ]$/.test(name) ||
        /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(name))))
    fail('GIT_LAYOUT_UNSUPPORTED')
}

// Rebuild a v2 index without stat-cache hits, paths outside the snapshot,
// assume-unchanged flags, split indexes or provider-supplied cache extensions.
async function gitIndex(data,requireBlob,checkpoint) {
  if (data.length<32 || data.toString('latin1',0,4)!=='DIRC' ||
      !gitSha1(data.subarray(0,-20)).equals(data.subarray(-20))) fail('GIT_METADATA_INVALID')
  if (data.readUInt32BE(4)!==2) fail('GIT_LAYOUT_UNSUPPORTED')
  const count=data.readUInt32BE(8), end=data.length-20
  if (count>gitEntryLimit) fail('GIT_METADATA_TOO_LARGE')
  let offset=12, previous, previousStage
  for (let i=0;i<count;i++) {
    if (offset+62>=end) fail('GIT_METADATA_INVALID')
    const flags=data.readUInt16BE(offset+60), mode=data.readUInt32BE(offset+24)
    if ((flags&0xc000) || ![0o100644,0o100755].includes(mode)) fail('GIT_LAYOUT_UNSUPPORTED')
    const length=flags&4095, start=offset+62, next=offset+Math.ceil((63+length)/8)*8
    if (next>end || length===4095 || data.indexOf(0,start)!==start+length) fail('GIT_METADATA_INVALID')
    const name=data.subarray(start,start+length), stage=(flags>>12)&3
    const order=previous?previous.compare(name):-1
    if (order>0 || (order===0 && (!previousStage || stage<=previousStage))) fail('GIT_METADATA_INVALID')
    previous=name
    previousStage=stage
    const parts=decode(name).split('/')
    if (parts.length>64) fail('GIT_METADATA_TOO_LARGE')
    parts.forEach(gitComponent)
    await requireBlob(data.toString('hex',offset+40,offset+60))
    data.fill(0,offset,offset+24).fill(0,offset+28,offset+40).fill(0,start+length,next)
    offset=next
  }
  for (let pos=offset;pos<end;) {
    await checkpoint()
    if (pos+8>end) fail('GIT_METADATA_INVALID')
    if (!['TREE','REUC'].includes(data.toString('latin1',pos,pos+4))) fail('GIT_LAYOUT_UNSUPPORTED')
    pos+=8+data.readUInt32BE(pos+4)
    if (pos>end) fail('GIT_METADATA_INVALID')
  }
  const body=data.subarray(0,offset)
  return Buffer.concat([body,gitSha1(body)])
}

async function gitSnapshot(path,protectedPath,meta,tree,deadline) {
  let steps=0, slice=performance.now()
  const head=gitHead({path},{protectedPath})
  if (head.objectFormat==='sha256') fail('GIT_LAYOUT_UNSUPPORTED')
  let entries=0, remaining=gitSnapshotLimit, inflated=gitSnapshotLimit, index, config
  const objects=new Map()
  const write=(file,data,mode=0o600)=>fs.writeFileSync(file,data,{flag:'wx',mode})
  // Share one slice across directory descent, expanded trees and index blobs.
  async function checkpoint() {
    const now=performance.now()
    if (now>=deadline) fail('GIT_TIMEOUT')
    if (++steps<32 && now-slice<8) return
    await new Promise(resolve=>setImmediate(resolve))
    steps=0
    slice=performance.now()
    if (slice>=deadline) fail('GIT_TIMEOUT')
  }
  async function walk(source,target,prefix,depth) {
    if (depth>64) fail('GIT_METADATA_TOO_LARGE')
    checkPath(source,false)
    const dir=fs.opendirSync(source,{encoding:'buffer'})
    try {
      for (let entry;(entry=dir.readSync());) {
        await checkpoint()
        if (++entries>gitEntryLimit) fail('GIT_METADATA_TOO_LARGE')
        const name=decode(entry.name), from=join(source,name), to=join(target,name)
        const part=prefix+name
        if (protectedPath?.(from)) fail('PROTECTED_STATE')
        const stat=fs.lstatSync(from)
        if (stat.isSymbolicLink() || relative(from,fs.realpathSync.native(from))!=='' ||
            (!stat.isDirectory() && (!stat.isFile() || stat.nlink!==1))) fail('UNSAFE_PATH')
        if (part!=='.git') gitComponent(name)
        if (/^\.git\/(?:worktrees|modules|commondir|reftable|refs\/replace\/.+|config\.worktree|objects\/info\/.+|objects\/pack\/.+|info\/(?:attributes|grafts)|hooks\/(?!.*\.sample$).+|.*\.lock)$/i.test(part))
          fail('GIT_LAYOUT_UNSUPPORTED')
        const admin=part==='.git' || part.startsWith('.git/')
        if (stat.isDirectory()) {
          if (!admin) fs.mkdirSync(to,{mode:0o700})
          await walk(from,to,part+'/',depth+1)
          continue
        }
        if (stat.size>gitFileLimit || stat.size>remaining) fail('GIT_METADATA_TOO_LARGE')
        const data=gitBytes(from,Math.min(remaining,gitFileLimit),protectedPath)
        remaining-=data.length
        if (!admin) write(to,data,0o600|(stat.mode&0o100))
        else if (part==='.git/config') config=gitSettings(data)
        else if (part==='.git/index') index=data
        else if (part.toLowerCase()==='.git/packed-refs' && /[ \t]refs\/replace\//i.test(decode(data)))
          fail('GIT_LAYOUT_UNSUPPORTED')
        else if (part==='.git/info/exclude') write(join(meta,'info','exclude'),data)
        else if (/^\.git\/objects\/[a-f0-9]{2}\/[a-f0-9]{38}$/.test(part))
          objects.set(part.slice(13).replace('/',''),data)
      }
    } finally { dir.closeSync() }
  }
  for (const name of ['info','objects','refs']) fs.mkdirSync(join(meta,name),{mode:0o700})
  await walk(path,tree,'',0)
  if (!config || (head.commit && !index)) fail('GIT_LAYOUT_UNSUPPORTED')
  write(join(meta,'config'),config)
  write(join(meta,'HEAD'),(head.commit??'ref: refs/heads/unborn')+'\n')

  // Only loose objects reachable from the current tree and index are needed.
  const copied=new Map()
  let treeEntries=0
  async function copyObject(id,kind,depth=0) {
    await checkpoint()
    if (depth>64) fail('GIT_METADATA_TOO_LARGE')
    // Count shared subtrees once per occurrence to bound the expanded checkout.
    if (kind==='blob' && copied.get(id)===kind) return
    const compressed=objects.get(id)
    if (!compressed || (copied.has(id) && copied.get(id)!==kind)) fail('GIT_METADATA_INVALID')
    let raw
    try { raw=inflateSync(compressed,{maxOutputLength:Math.min(gitFileLimit+64,inflated)+1}) }
    catch (error) { fail(error.code==='ERR_BUFFER_TOO_LARGE'?'GIT_METADATA_TOO_LARGE':'GIT_METADATA_INVALID') }
    inflated-=raw.length
    const start=raw.indexOf(0)+1
    if (inflated<0 || raw.length-start>gitFileLimit) fail('GIT_METADATA_TOO_LARGE')
    if (!start || raw.toString('latin1',0,start-1)!==kind+' '+(raw.length-start) ||
        gitSha1(raw).toString('hex')!==id) fail('GIT_METADATA_INVALID')
    if (!copied.has(id)) {
      const bucket=join(meta,'objects',id.slice(0,2))
      fs.mkdirSync(bucket,{recursive:true,mode:0o700})
      write(join(bucket,id.slice(2)),compressed)
      copied.set(id,kind)
    }
    if (kind==='commit') {
      const match=/^tree ([a-f0-9]{40})\n/.exec(raw.toString('latin1',start,start+46))
      if (!match) fail('GIT_METADATA_INVALID')
      await copyObject(match[1],'tree')
    }
    if (kind==='tree') for (let pos=start;pos<raw.length;) {
      if (++treeEntries>gitEntryLimit) fail('GIT_METADATA_TOO_LARGE')
      const end=raw.indexOf(0,pos), space=raw.indexOf(32,pos)
      if (space<pos || space>=end || end+21>raw.length) fail('GIT_METADATA_INVALID')
      const mode=raw.toString('latin1',pos,space)
      if (!['100644','100755','40000'].includes(mode)) fail('GIT_LAYOUT_UNSUPPORTED')
      gitComponent(decode(raw.subarray(space+1,end)))
      await copyObject(raw.toString('hex',end+1,end+21),mode==='40000'?'tree':'blob',depth+1)
      pos=end+21
    }
  }
  if (head.commit) await copyObject(head.commit,'commit')
  if (index) write(join(meta,'index'),await gitIndex(index,id=>copyObject(id,'blob'),checkpoint))
  await checkpoint()
  if (JSON.stringify(head)!==JSON.stringify(gitHead({path},{protectedPath}))) fail('GIT_METADATA_CHANGED')
}

let activeGit=0
async function gitStatus({path},{protectedPath}={}) {
  if (activeGit>=2) fail('GIT_BUSY')
  if (gitUnavailable()) fail('GIT_UNAVAILABLE')
  activeGit++
  try {
    const deadline=performance.now()+5000
    const result=await gitCheckout(path,protectedPath,deadline)
    if (performance.now()>=deadline) fail('GIT_TIMEOUT')
    return result
  } catch (error) {
    // Async filesystem rejections may contain owner and scratch paths.
    fail(/^[A-Z][A-Z0-9_]*$/.test(error?.code)?error.code:'IO_ERROR')
  } finally { activeGit-- }
}

async function gitCheckout(path,protectedPath,deadline) {
  const parent=os.tmpdir()
  checkPath(parent,false)
  const rel=relative(path,parent)
  if (!isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+sep)) fail('UNSAFE_PATH')
  const root=fs.mkdtempSync(join(parent,'twin-git-'))
  try {
    const meta=join(root,'repo'), tree=join(root,'tree')
    fs.mkdirSync(meta,{mode:0o700})
    fs.mkdirSync(tree,{mode:0o700})
    await gitSnapshot(path,protectedPath,meta,tree,deadline)
    const timeout=Math.floor(deadline-performance.now())
    if (timeout<1) fail('GIT_TIMEOUT')
    const env={HOME:root,USERPROFILE:root,XDG_CONFIG_HOME:root,LC_ALL:'C',
      GIT_DIR:meta,GIT_WORK_TREE:tree,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'none'),
      GIT_ATTR_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'',GIT_NO_LAZY_FETCH:'1',
      GIT_NO_REPLACE_OBJECTS:'1',GIT_OPTIONAL_LOCKS:'0'}
    if (process.platform==='win32') env.SystemRoot='C:\\Windows'
    const maxBuffer=512*1024
    const {error,stdout,stderr}=await new Promise(resolve=>{
      childProcess.execFile(gitExecutable,['status','--porcelain=v1','-z','--no-renames',
        '--untracked-files=all','--ignore-submodules=all'],{cwd:root,env,shell:false,windowsHide:true,
        encoding:'buffer',timeout,killSignal:'SIGKILL',maxBuffer},
        (error,stdout,stderr)=>resolve({error,stdout,stderr}))
    }).catch(()=>fail('GIT_STATUS_FAILED'))
    if (error?.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || error?.code==='ENOBUFS' ||
        stdout?.length>maxBuffer) fail('GIT_METADATA_TOO_LARGE')
    if (error?.code==='ENOENT') fail('GIT_UNAVAILABLE')
    if (error?.killed || error?.code==='ETIMEDOUT' || performance.now()>=deadline) fail('GIT_TIMEOUT')
    if (error || stderr?.length || !Buffer.isBuffer(stdout)) fail('GIT_STATUS_FAILED')
    const counts={clean:!stdout.length,staged:0,modified:0,untracked:0,conflicted:0}
    for (let pos=0;pos<stdout.length;) {
      const end=stdout.indexOf(0,pos), code=stdout.toString('latin1',pos,pos+2)
      if (end<pos+4 || stdout[pos+2]!==32) fail('GIT_STATUS_FAILED')
      if (code==='??') counts.untracked++
      else if (['DD','AU','UD','UA','DU','AA','UU'].includes(code)) counts.conflicted++
      else {
        if (!/^[ MAD][ MD]$/.test(code) || code==='  ') fail('GIT_STATUS_FAILED')
        if (code[0]!==' ') counts.staged++
        if (code[1]!==' ') counts.modified++
      }
      pos=end+1
    }
    return counts
  } finally { await fs.promises.rm(root,{recursive:true,force:true}) }
}

const inputFlags=fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW??0) | (fs.constants.O_NONBLOCK??0)

function inputSnapshot(path,protectedPath,partLength) {
  const before=fs.lstatSync(path,{bigint:true})
  if (before.isSymbolicLink()) fail('UNSAFE_PATH')
  if (!before.isFile()) fail('NOT_FILE')
  if (protectedPath?.(path)) fail('PROTECTED_STATE')
  if (partLength!==undefined) {
    if (!before.ino || before.nlink!==1n || (process.getuid && before.uid!==BigInt(process.getuid()))) fail('UNSAFE_PATH')
    if (before.size!==BigInt(partLength)) fail('HASH_MISMATCH')
  }
  const size=Number(before.size)
  if (!Number.isSafeInteger(size) || size<0) fail('FILE_TOO_LARGE')
  const same=stat=>stat?.isFile() && stat.dev===before.dev && stat.ino===before.ino &&
    stat.size===before.size && stat.mtimeNs===before.mtimeNs && stat.ctimeNs===before.ctimeNs &&
    (partLength===undefined || (stat.nlink===1n && stat.uid===before.uid))
  return {size,verify(opened) {
    checkPath(path,true)
    if (protectedPath?.(path)) fail('PROTECTED_STATE')
    if (!same(opened) || !same(fs.lstatSync(path,{bigint:true,throwIfNoEntry:false}))) fail('FILE_CHANGED')
  }}
}

// Only translate disappearance once the initial named file was observed.
// Async filesystem rejections must not expose native messages or paths.
function inputFailure(error) {
  const code=error?.code
  if (['ENOENT','ENOTDIR','EISDIR','ELOOP','ESTALE'].includes(code)) fail('FILE_CHANGED')
  fail(typeof code==='string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)?code:'IO_ERROR')
}

function read({path,...range},{protectedPath}={}) {
  const {size,verify}=inputSnapshot(path,protectedPath)
  let fd
  try {
    fd=fs.openSync(path,inputFlags)
    verify(fs.fstatSync(fd,{bigint:true}))
    // A change during a split UTF-8 sequence takes precedence over a decode error.
    try { return readRange(fd,size,range) }
    finally { verify(fs.fstatSync(fd,{bigint:true})) }
  } catch (error) { inputFailure(error) }
  finally { if (fd!==undefined) fs.closeSync(fd) }
}

function readRange(fd,size,{offset=0,length=8192,encoding='utf8'}) {
  const expected=Math.min(length,Math.max(0,size-offset))
  const buf=bytes(fd,offset,expected)
  if (buf.length!==expected) fail('FILE_CHANGED')
  let count=buf.length, data
  if (encoding==='base64') data=buf.toString('base64')
  else {
    try {
      const decoder=new TextDecoder('utf8',{fatal:true,ignoreBOM:true})
      data=decoder.decode(buf,{stream:offset+count<size})
    } catch { fail('INVALID_UTF8') }
    count=Buffer.byteLength(data)
    if (count<buf.length) {
      // Verify the whole pending scalar before returning the shorter page.
      const width=buf[count]<0xe0?2:buf[count]<0xf0?3:4
      if (width>size-offset-count) fail('INVALID_UTF8')
      const pending=bytes(fd,offset+count,width)
      if (pending.length!==width) fail('FILE_CHANGED')
      decode(pending)
      if (!count) fail('RANGE_TOO_SMALL')
    }
  }
  return {offset,encoding,size,bytes:count,eof:offset+count>=size,data}
}

let activeHashes=0
function hash({path},{protectedPath}={}) {
  if (activeHashes>=2) fail('HASH_BUSY')
  const snapshot=inputSnapshot(path,protectedPath)
  return hashContents(path,snapshot)
}

async function hashContents(path,{size,verify}) {
  activeHashes++
  try {
    const hasher=createHash('sha256')
    const handle=await fs.promises.open(path,inputFlags)
    let end
    try {
      verify(await handle.stat({bigint:true}))
      const buffer=Buffer.allocUnsafe(Math.min(size,1024*1024))
      for (let offset=0;offset<size;) {
        const length=Math.min(buffer.length,size-offset)
        const {bytesRead}=await handle.read(buffer,0,length,offset)
        if (!Number.isInteger(bytesRead) || bytesRead<=0 || bytesRead>length) fail('FILE_CHANGED')
        hasher.update(buffer.subarray(0,bytesRead))
        offset+=bytesRead
      }
      end=await handle.stat({bigint:true})
    } finally { await handle.close() }
    // Check the named path and protection after the last asynchronous yield.
    verify(end)
    return {size,sha256:hasher.digest('hex')}
  } catch (error) { inputFailure(error) }
  finally { activeHashes-- }
}

function logVersion(stat) {
  return digest([stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':'))
}

function currentLog(path,fd) {
  const stat=fs.fstatSync(fd,{bigint:true})
  const named=fs.lstatSync(path,{bigint:true,throwIfNoEntry:false})
  const version=logVersion(stat)
  if (!named?.isFile() || logVersion(named)!==version) fail('LOG_CHANGED')
  const size=Number(stat.size)
  if (!Number.isSafeInteger(size)) fail('FILE_TOO_LARGE')
  return {version,size}
}

function logPosition(cursor,scope,version,size) {
  if (cursor===undefined) return {offset:0,lineStart:null}
  const match=/^([a-f0-9]{64}):([a-f0-9]{64}):(0|[1-9][0-9]{0,15}):(-|0|[1-9][0-9]{0,15})$/.exec(cursor)
  if (!match || match[0]!==cursor || match[2]!==scope) fail('INVALID_LOG_CURSOR')
  if (match[1]!==version) fail('LOG_CHANGED')
  const offset=Number(match[3])
  const lineStart=match[4]==='-'?null:Number(match[4])
  if (!Number.isSafeInteger(offset) || offset>size || (lineStart!==null && lineStart>=offset))
    fail('INVALID_LOG_CURSOR')
  return {offset,lineStart}
}

function logSeverity(text) {
  const prefix=/^[ \t]*(?:\[([a-z]+)\]|([a-z]+)(?=[: \t]|$))/i.exec(text)
  const level=(prefix?.[1]??prefix?.[2])?.toLowerCase()
  return level==='warning'?'warn':logSeverities.includes(level)?level:null
}

// Consume only complete LF/CRLF records. The cursor carries the start of any
// oversized line being skipped, so a later page never interprets its suffix as a record.
function readLog({path,contains,severity,maxBytes=16384,maxLines=50,cursor},{fitsResponse}={}) {
  return file(path,fd=>{
    const {version,size}=currentLog(path,fd)
    const scope=digest(JSON.stringify([path,contains,severity]))
    const initial=logPosition(cursor,scope,version,size)
    const start=initial.offset
    const state={...initial,scannedLines:0,skippedLongLines:0}
    const boundary=initial.lineStart??start
    const validBoundary=boundary===0 || bytes(fd,boundary-1,1)[0]===10
    const requested=Math.min(maxBytes,size-start)
    const chunk=bytes(fd,start,requested)
    if (chunk.length!==requested || currentLog(path,fd).version!==version) fail('LOG_CHANGED')
    if (!validBoundary) fail('INVALID_LOG_CURSOR')

    const matches=[]
    let position=0, incompleteTail=null
    while (position<chunk.length && state.scannedLines<maxLines) {
      const newline=chunk.indexOf(10,position)
      if (newline===-1) {
        if (start+chunk.length===size) {
          const offset=state.lineStart??state.offset
          incompleteTail={offset,bytes:size-offset}
          state.offset=size
        } else if (position===0) {
          state.lineStart ??= state.offset
          state.offset=start+chunk.length
        }
        break
      }
      const offset=state.offset
      const endOffset=start+newline+1
      if (state.lineStart!==null) {
        state.skippedLongLines++
        state.lineStart=null
      } else {
        const end=chunk[newline-1]===13?newline-1:newline
        const text=decode(chunk.subarray(position,end))
        const level=logSeverity(text)
        if ((contains===undefined || text.includes(contains)) && (severity===undefined || severity===level))
          matches.push({line:{offset,endOffset,severity:level,text},before:{...state}})
      }
      state.scannedLines++
      state.offset=endOffset
      position=newline+1
    }

    function page(lines,position,stopReason,tail=null) {
      const eof=position.offset===size
      const nextCursor=eof?null:`${version}:${scope}:${position.offset}:${position.lineStart??'-'}`
      return {
        lines,scannedBytes:position.offset-start,scannedLines:position.scannedLines,
        skippedLongLines:position.skippedLongLines,incompleteTail:tail,eof,
        truncated:stopReason!==null || position.skippedLongLines>0,stopReason,nextCursor
      }
    }
    const reason=incompleteTail?'incomplete_tail':state.offset===size?null:
      state.scannedLines===maxLines?'line_limit':'byte_limit'
    const result=page(matches.map(match=>match.line),state,reason,incompleteTail)
    if (!fitsResponse || fitsResponse(result) || !matches.length) return result

    // Page at the next unreturned matching record. If its text alone cannot
    // fit, expose the original byte range for file.read and make progress.
    let best, low=1, high=matches.length-1
    while (low<=high) {
      const count=Math.floor((low+high)/2)
      const candidate=page(matches.slice(0,count).map(match=>match.line),matches[count].before,'response_limit')
      if (fitsResponse(candidate)) {
        best=candidate
        low=count+1
      } else high=count-1
    }
    if (best) return best
    const {offset,endOffset,severity:level}=matches[0].line
    return page([{offset,endOffset,severity:level,textOmitted:true}],matches[1]?.before??state,
      'response_limit',matches.length===1?incompleteTail:null)
  })
}

function walk({path,query,limit=50},{protectedPath}={}) {
  const queue=[path], results=[]
  let scanned=0, skipped=0
  const result=truncated=>({[query?'matches':'entries']:results,truncated,scanned,skipped})
  for (const current of queue) {
    let dir
    try {
      if (!fs.lstatSync(current).isDirectory()) fail('NOT_DIRECTORY')
      dir=fs.opendirSync(current)
      for (let entry; (entry=dir.readSync());) {
        if (scanned>=4096) return result(true)
        scanned++
        if (entry.name.startsWith('.twin-')) continue
        const full=join(current,entry.name)
        if (query && entry.isDirectory()) queue.push(full)
        if (query && !entry.name.toLowerCase().includes(query.toLowerCase())) continue
        if (protectedPath?.(full)) continue
        if (results.length===limit) return result(true)
        results.push({name:entry.name,path:full,type:kind(entry)})
      }
    } catch (err) {
      if (current===path) throw err
      skipped++
    } finally { dir?.closeSync() }
  }
  return result(false)
}

function snapshot(name,expected,maximum=maxEdit) {
  return file(name,(fd,stat)=>{
    if (stat.size>maximum) fail('FILE_TOO_LARGE')
    const data=bytes(fd,0,stat.size)
    if (data.length!==stat.size || digest(data)!==expected) fail('HASH_MISMATCH')
    return {data,stat}
  })
}
function diff(oldText,newText) {
  const a=oldText.split('\n'), b=newText.split('\n')
  let start=0, tail=0
  while (start<a.length && a[start]===b[start]) start++
  while (tail<Math.min(a.length,b.length)-start && a.at(-1-tail)===b.at(-1-tail)) tail++
  const change=lines=>{
    const count=lines.length-start-tail
    const excerpt=lines.slice(start,start+Math.min(count,5)).join('\n')
    return {count,preview:excerpt.slice(0,512).toWellFormed(),truncated:count>5 || excerpt.length>512}
  }
  return {firstLine:start+1,removed:change(a),added:change(b)}
}
function save(name,data) {
  fs.writeFileSync(name,data,{flag:'wx',mode:0o600,flush:true})
}
const binding=(path,oldHash,newHash,nonce)=>digest(JSON.stringify([path,oldHash,newHash,nonce]))
const partsBinding=(path,oldHash,newHash,nonce)=>
  digest(JSON.stringify([path,oldHash,newHash,nonce,'file.stage_binary_parts']))
function stageLimit(path,stageId,candidate) {
  const nonce=stageId.slice(0,32), original=stageId.slice(32,96), tag=stageId.slice(96)
  if (tag===binding(path,original,candidate,nonce)) return maxEdit
  if (tag===partsBinding(path,original,candidate,nonce)) return maxAssembly
  fail('HASH_MISMATCH')
}
const location=(path,nonce)=>join(dirname(path),'.twin-'+nonce)
function stage(args,nonce=random()) {
  const candidate=Buffer.from(args.content)
  if (candidate.length>maxEdit) fail('FILE_TOO_LARGE')
  return prepareStage(args,nonce,candidate,digest(candidate),args.content)
}

function binaryCandidate({contentBase64,sha256}) {
  // Node's decoder also accepts whitespace, unpadded and URL-safe encodings.
  const candidate=Buffer.from(contentBase64,'base64')
  if (candidate.toString('base64')!==contentBase64) fail('INVALID_INPUT')
  if (candidate.length>maxEdit) fail('FILE_TOO_LARGE')
  if (digest(candidate)!==sha256) fail('HASH_MISMATCH')
  return candidate
}

export function createsFile(id) {
  return id==='file.create_binary' || id==='file.assemble_binary'
}

// Read each derived part once before any write. Keep the verified buffers for
// publication rather than reopening mutable inputs or concatenating a second copy.
function assemblyParts({path,sha256,size},protectedPath) {
  const parts=[], recheck=[], hasher=createHash('sha256')
  for (let i=0,remaining=size;remaining>0;i++,remaining-=maxEdit) {
    const name=join(dirname(path),'transfer-'+sha256+'-'+i+'.part')
    checkPath(name,true)
    const length=Math.min(maxEdit,remaining)
    const {verify}=inputSnapshot(name,protectedPath,length)
    let fd
    try {
      fd=fs.openSync(name,inputFlags)
      verify(fs.fstatSync(fd,{bigint:true}))
      const part=bytes(fd,0,length)
      const after=fs.fstatSync(fd,{bigint:true})
      verify(after)
      recheck.push(()=>verify(after))
      if (part.length!==length) fail('FILE_CHANGED')
      hasher.update(part)
      parts.push(part)
    } catch (error) { inputFailure(error) }
    finally { if (fd!==undefined) fs.closeSync(fd) }
  }
  // Earlier parts may have changed while a subsequent part was being read.
  for (const verify of recheck) verify()
  if (hasher.digest('hex')!==sha256) fail('HASH_MISMATCH')
  return parts
}

// Reject device and alias syntax before even consulting the protected-file list.
export function checkCreateName(name) {
  if (!isAbsolute(name) || name.includes('\0') || normalize(name)!==name || /^[/\\]{2}/.test(name) ||
      name.endsWith(sep)) fail('INVALID_INPUT')
  if (process.platform!=='win32') return
  if (!/^[a-z]:\\/i.test(name) || name.slice(2).includes(':')) fail('INVALID_INPUT')
  for (const part of name.slice(3).split(sep)) {
    if (/[<>"|?*\x00-\x1f]|[. ]$|~[0-9]+(?:\.|$)/.test(part) ||
        /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part))
      fail('UNSAFE_PATH')
  }
}

function createParent(path) {
  checkCreateName(path)
  checkPath(path,true)
  const parent=dirname(path), stat=fs.lstatSync(parent,{bigint:true})
  if (!stat.isDirectory()) fail('ENOTDIR')
  if (!stat.ino || relative(parent,fs.realpathSync.native(parent))!=='') fail('UNSAFE_PATH')
  return stat.dev+':'+stat.ino
}

// Keep the nonce secret. A replacement pair with identical bytes and its own
// two hardlinks cannot supply the proof name for the original file identity.
function creationProof({path,sha256,size},nonce,parent,stat) {
  if (typeof nonce!=='string' || !/^[a-f0-9]{32}$/.test(nonce)) fail('INVALID_INPUT')
  const identity=stat?[stat.dev,stat.ino,stat.birthtimeNs].join(':'):null
  const binding=[nonce,parent,path,sha256,identity]
  // Preserve the existing one-part proof format for pending claims.
  if (size!==undefined) binding.push('file.assemble_binary',size)
  const tag=digest(JSON.stringify(binding))
  return join(dirname(path),(stat?'.twin-create-':'.twin-pending-')+tag)
}

function checkCreation(fd,args,parent,size,...names) {
  const {path,sha256}=args
  const stat=fs.fstatSync(fd,{bigint:true})
  if (!stat.isFile() || !stat.ino || stat.size!==BigInt(size) || stat.nlink!==BigInt(names.length) ||
      (process.getuid && (stat.uid!==BigInt(process.getuid()) || (stat.mode&0o7077n)))) fail('OPERATION_UNKNOWN')
  const hasher=createHash('sha256'), buffer=Buffer.allocUnsafe(Math.min(maxEdit,size))
  for (let offset=0;offset<size;) {
    const length=Math.min(buffer.length,size-offset)
    const count=fs.readSync(fd,buffer,0,length,offset)
    if (!Number.isInteger(count) || count<=0 || count>length) fail('OPERATION_UNKNOWN')
    hasher.update(buffer.subarray(0,count))
    offset+=count
  }
  if (hasher.digest('hex')!==sha256 || createParent(path)!==parent) fail('OPERATION_UNKNOWN')
  for (const name of names) {
    const named=fs.lstatSync(name,{bigint:true})
    if (!named.isFile() || named.dev!==stat.dev || named.ino!==stat.ino || named.nlink!==stat.nlink ||
        named.size!==stat.size || named.ctimeNs!==stat.ctimeNs || named.mtimeNs!==stat.mtimeNs)
      fail('OPERATION_UNKNOWN')
  }
  return {created:true,sha256,bytes:size}
}

function createBinary(args,{nonce,precondition,protectedPath}={},handler) {
  const {path}=args, parent=createParent(path)
  const existing=fs.lstatSync(path,{throwIfNoEntry:false})
  if (existing) fail(existing.isSymbolicLink()?'UNSAFE_PATH':'EEXIST')
  if (precondition!==undefined && precondition?.parent!==parent) fail('UNSAFE_PATH')
  const assembling=handler==='file.assemble_binary'
  const parts=assembling?assemblyParts(args,protectedPath):[binaryCandidate(args)]
  const size=assembling?args.size:parts[0].length
  if (assembling && createParent(path)!==parent) fail('FILE_CHANGED')
  const pending=creationProof(args,nonce,parent)
  return ()=>{
    // Keep the original descriptor open across publication. An ambiguous failure
    // preserves evidence, never removes a competing destination or repeats a link.
    const fd=fs.openSync(pending,'wx+',0o600)
    try {
      for (const part of parts) fs.writeFileSync(fd,part)
      fs.fsyncSync(fd)
      checkCreation(fd,args,parent,size,pending)
      // Promote only with exclusive links. A rename could replace another file.
      const proof=creationProof(args,nonce,parent,fs.fstatSync(fd,{bigint:true}))
      fs.linkSync(pending,proof)
      checkCreation(fd,args,parent,size,pending,proof)
      fs.unlinkSync(pending)
      checkCreation(fd,args,parent,size,proof)
      fs.linkSync(proof,path)
      return checkCreation(fd,args,parent,size,proof,path)
    } finally { fs.closeSync(fd) }
  }
}

function verifyCreation({handler,request:{args},nonce,precondition}) {
  const parent=createParent(args.path)
  if (precondition?.parent!==parent) fail('OPERATION_UNKNOWN')
  // Source parts are deliberately irrelevant after publication.
  const size=handler==='file.assemble_binary'?args.size:binaryCandidate(args).length
  if (handler==='file.assemble_binary' && (!Number.isSafeInteger(size) || size<=maxEdit || size>maxAssembly))
    fail('OPERATION_UNKNOWN')
  const proof=creationProof(args,nonce,parent,fs.lstatSync(args.path,{bigint:true}))
  const result=file(proof,fd=>{
    if (creationProof(args,nonce,parent,fs.fstatSync(fd,{bigint:true}))!==proof) fail('OPERATION_UNKNOWN')
    return checkCreation(fd,args,parent,size,proof,args.path)
  })
  return {proof,result}
}

function stageBinary(args,nonce=random()) {
  const candidate=binaryCandidate(args)
  return prepareStage(args,nonce,candidate,args.sha256)
}

function stageBinarySource(path,expected,protectedPath) {
  let fd
  try {
    const {size,verify}=inputSnapshot(path,protectedPath)
    if (size>maxAssembly) fail('FILE_TOO_LARGE')
    fd=fs.openSync(path,inputFlags)
    verify(fs.fstatSync(fd,{bigint:true}))
    const data=bytes(fd,0,size), after=fs.fstatSync(fd,{bigint:true})
    verify(after)
    if (data.length!==size || digest(data)!==expected) fail('HASH_MISMATCH')
    return {data,verify:()=>verify(after)}
  } catch (error) { inputFailure(error) }
  finally { if (fd!==undefined) fs.closeSync(fd) }
}

function stageBinaryParts(args,{nonce=random(),protectedPath}={}) {
  const source=stageBinarySource(args.path,args.expectedSha256,protectedPath)
  const parts=assemblyParts(args,protectedPath)
  source.verify()
  const candidate=Buffer.concat(parts,args.size)
  return prepareStage(args,nonce,candidate,args.sha256,undefined,{
    limit:maxAssembly,bind:partsBinding,data:source.data,verify:source.verify
  })
}

function binaryStageReceipt(path,stageId,expectedSha256,sha256,bytes) {
  const stage=verifiedStage({path,stageId})
  if (stage.entries.length!==2 || stage.original!==expectedSha256 ||
      stage.candidate!==sha256 || stage.bytes!==bytes || sha256===expectedSha256) fail('OPERATION_UNKNOWN')
  return {stageId,expectedSha256,sha256,bytes}
}

function prepareStage({path,expectedSha256},nonce,candidate,sha256,text,
    {limit=maxEdit,bind=binding,data:prepared,verify}={}) {
  const {data}=prepared===undefined?snapshot(path,expectedSha256,limit):{data:prepared}
  if (sha256===expectedSha256) fail('NO_CHANGE')
  const binary=text===undefined
  const summary=binary?null:diff(decode(data),text)
  const folder=location(path,nonce)
  const stageId=nonce+expectedSha256+bind(path,expectedSha256,sha256,nonce)
  return ()=>{
    verify?.()
    fs.mkdirSync(folder,{mode:0o700})
    try {
      save(join(folder,'original'),data)
      save(join(folder,'candidate'),candidate)
      verify?.()
      if (binary) return binaryStageReceipt(path,stageId,expectedSha256,sha256,candidate.length)
      snapshot(join(folder,'candidate'),sha256,limit)
      snapshot(join(folder,'original'),expectedSha256,limit)
      return {stageId,expectedSha256,sha256,diff:summary}
    } catch (err) {
      // Preserve failed binary stages for review. A concurrent writer may own an entry.
      if (!binary) fs.rmSync(folder,{recursive:true,force:true})
      throw err
    }
  }
}

// Retain displaced inodes until explicit discard. A process with an older
// writable descriptor can continue editing them after installation.
function heldName(folder,stat,expected) {
  return 'held-'+digest(JSON.stringify([folder,stat.dev,stat.ino,expected]))
}
function replacementTarget(path,expected,limit=maxEdit) {
  const {stat}=snapshot(path,expected,limit)
  if (stat.nlink!==1 || (stat.mode & 0o7000) || (process.getuid && stat.uid!==process.getuid()))
    fail('UNSAFE_TARGET')
  fs.accessSync(path,fs.constants.W_OK)
  return stat
}
function replace(path,folder,data,expected,next,limit=maxEdit) {
  const tmp=join(folder,random())
  save(tmp,data)
  try {
    snapshot(tmp,next,limit)
    const probe=join(folder,random())
    fs.linkSync(tmp,probe)
    fs.unlinkSync(probe)
    const stat=replacementTarget(path,expected,limit)
    if (process.getuid && stat.gid!==fs.statSync(tmp).gid) fail('UNSAFE_TARGET')
    fs.chmodSync(tmp,stat.mode & 0o777)
    const held=join(folder,'held-'+random())
    // The target is briefly absent. No rename ever replaces a live target.
    fs.renameSync(path,held)
    try {
      const moved=snapshot(held,expected,limit).stat
      if (moved.dev!==stat.dev || moved.ino!==stat.ino || moved.mode!==stat.mode ||
          moved.uid!==stat.uid || moved.gid!==stat.gid || moved.nlink!==1) fail('FILE_CHANGED')
      fs.linkSync(tmp,path)
    } catch (err) {
      // An intervening creator owns the target. Keep the held file for recovery.
      try {
        fs.linkSync(held,path)
        fs.unlinkSync(held)
      } catch { fail('RECOVERY_REQUIRED') }
      throw err
    }
    try {
      snapshot(held,expected,limit)
      const checked=join(folder,heldName(folder,stat,expected))
      fs.linkSync(held,checked)
      fs.unlinkSync(held)
    } catch { fail('RECOVERY_REQUIRED') }
  } finally { fs.rmSync(tmp,{force:true}) }
}
function commit({path,stageId,expectedSha256,sha256},undo=false) {
  const nonce=stageId.slice(0,32), original=stageId.slice(32,96)
  const candidate=undo?expectedSha256:sha256
  if (!undo && original!==expectedSha256) fail('HASH_MISMATCH')
  const limit=stageLimit(path,stageId,candidate)
  const folder=location(path,nonce)
  if (!fs.lstatSync(folder).isDirectory()) fail('UNSAFE_PATH')
  const old=snapshot(join(folder,'original'),original,limit).data
  const edited=snapshot(join(folder,'candidate'),candidate,limit).data
  const next=undo?original:candidate
  // Reject a stale target before creating a temporary file. replace checks again
  // immediately before the move so a concurrent edit is still detected.
  replacementTarget(path,expectedSha256,limit)
  return ()=>{
    replace(path,folder,undo?old:edited,expectedSha256,next,limit)
    try { snapshot(path,next,limit) }
    catch {
      try {
        replace(path,folder,undo?edited:old,next,expectedSha256,limit)
        snapshot(path,expectedSha256,limit)
      } catch { fail('RECOVERY_REQUIRED') }
      fail('VERIFY_FAILED_RESTORED')
    }
    return {sha256:next,rolledBack:undo}
  }
}

function verifiedStage({path,stageId}) {
  const nonce=stageId.slice(0,32), original=stageId.slice(32,96)
  const folder=location(path,nonce)
  const owned=stat=>!process.getuid || (stat.uid===process.getuid() && !(stat.mode & 0o077))
  const dir=fs.lstatSync(folder)
  if (!dir.isDirectory() || !owned(dir)) fail('UNSAFE_STAGE')
  const entries=fs.readdirSync(folder)
  if (!entries.includes('original') || !entries.includes('candidate')) fail('UNSAFE_STAGE')
  const old=join(folder,'original'), edited=join(folder,'candidate')
  const stats=[old,edited].map(name=>fs.lstatSync(name))
  for (const stat of stats) {
    if (!stat.isFile() || !owned(stat) || stat.nlink!==1 || stat.size>maxAssembly) fail('UNSAFE_STAGE')
  }
  const {data}=snapshot(old,original,maxAssembly)
  const candidate=file(edited,(fd,stat)=>digest(bytes(fd,0,stat.size)))
  const limit=stageLimit(path,stageId,candidate)
  if ((limit===maxEdit && stats.some(stat=>stat.size>maxEdit)) ||
      (limit===maxAssembly && stats[1].size<maxEdit)) fail('UNSAFE_STAGE')
  return {folder,entries,old,edited,original,candidate,data,limit,bytes:stats[1].size}
}

// Read both identities from open descriptors without rounding Windows file IDs.
function verifyRecoveryLink(proof,path,original,limit=maxEdit) {
  file(proof,proofFd=>file(path,(targetFd,stat)=>{
    const source=fs.fstatSync(proofFd,{bigint:true}), target=fs.fstatSync(targetFd,{bigint:true})
    if (!source.ino || source.dev!==target.dev || source.ino!==target.ino ||
        target.nlink!==2n || stat.size>limit) fail('OPERATION_UNKNOWN')
    const data=bytes(targetFd,0,stat.size)
    if (data.length!==stat.size || digest(data)!==original) fail('OPERATION_UNKNOWN')
  }))
}
const recoveryProof=(folder,nonce)=>join(folder,'recovery-'+nonce)

function recover(args,nonce) {
  const {path}=args
  if (fs.lstatSync(path,{throwIfNoEntry:false})) fail('EEXIST')
  const {folder,entries,original,candidate,data,limit}=verifiedStage(args)
  const pending=entries.filter(name=>/^held-[a-f0-9]{32}$/.test(name))
  if (pending.length!==1) fail('UNSAFE_STAGE')
  const displaced=join(folder,pending[0])
  const stat=fs.lstatSync(displaced)
  if (!stat.isFile() || stat.nlink!==1 || stat.size>limit || (stat.mode & 0o7000) ||
      (process.getuid && stat.uid!==process.getuid())) fail('UNSAFE_STAGE')
  // Interrupted apply holds original bytes. Interrupted rollback holds candidate bytes.
  const moved=file(displaced,fd=>digest(bytes(fd,0,stat.size)))
  if (moved!==original && moved!==candidate) fail('HASH_MISMATCH')
  // The exclusive source name binds the two links to this operation's durable nonce.
  const tmp=nonce?recoveryProof(folder,nonce):join(folder,random())
  return ()=>{
    save(tmp,data)
    let linked=false
    try {
      snapshot(tmp,original,limit)
      if (process.getuid && fs.statSync(tmp).gid!==stat.gid) fail('UNSAFE_STAGE')
      fs.chmodSync(tmp,stat.mode & 0o777)
      fs.linkSync(tmp,path)
      linked=true
      try { verifyRecoveryLink(tmp,path,original,limit) }
      catch { fail('RECOVERY_REQUIRED') }
    } finally {
      if (!nonce || !linked) fs.unlinkSync(tmp)
    }
    return {recovered:true,sha256:original,stageReviewRequired:true}
  }
}

function discard(args) {
  const {folder,entries,old,edited,original,candidate,limit}=verifiedStage(args)
  const held=entries.filter(name=>name!=='original' && name!=='candidate')
  if (held.some(name=>!/^held-[a-f0-9]{64}$/.test(name))) fail('UNSAFE_STAGE')
  for (const name of held) {
    const staged=join(folder,name)
    const stat=fs.lstatSync(staged)
    if (!stat.isFile() || stat.nlink!==1 || (process.getuid && stat.uid!==process.getuid()))
      fail('UNSAFE_STAGE')
    const expected=[original,candidate].find(hash=>heldName(folder,stat,hash)===name)
    if (!expected) fail('UNSAFE_STAGE')
    snapshot(staged,expected,limit)
  }
  return ()=>{
    for (const name of held) fs.unlinkSync(join(folder,name))
    fs.unlinkSync(edited)
    fs.unlinkSync(old)
    fs.rmdirSync(folder)
    return {discarded:true}
  }
}

// Capture only evidence needed to distinguish the intended transition from a
// preexisting final state. No action is retried by these observers.
export function filePrecondition(id,args) {
  if (createsFile(id)) {
    try {
      const parent=createParent(args.path)
      return fs.lstatSync(args.path,{throwIfNoEntry:false})?null:{parent}
    } catch { return null }
  }
  if (!['file.apply','file.rollback','file.recover','file.discard'].includes(id)) return null
  try {
    checkPath(args.path,id==='file.recover' || id==='file.discard')
    const stage=verifiedStage(args)
    if (id==='file.discard') return {present:true}
    if (id==='file.recover') return {missing:!fs.lstatSync(args.path,{throwIfNoEntry:false}) &&
      stage.entries.some(n=>/^held-[a-f0-9]{32}$/.test(n))}
    const {stat}=snapshot(args.path,args.expectedSha256,stage.limit)
    return {held:heldName(stage.folder,stat,args.expectedSha256)}
  } catch { return null }
}

export function filePostcondition(intent) {
  const {handler:id,request:{args},nonce,precondition}=intent
  if (createsFile(id)) return verifyCreation(intent).result
  checkPath(args.path,id==='file.recover' || id==='file.discard')
  if (['file.stage','file.stage_binary','file.stage_binary_parts'].includes(id)) {
    const {path,content,expectedSha256}=args
    const parts=id==='file.stage_binary_parts', binary=id!=='file.stage'
    const candidate=parts?undefined:(binary?binaryCandidate(args):Buffer.from(content))
    const sha256=binary?args.sha256:digest(candidate)
    const bind=parts?partsBinding:binding
    const stageId=nonce+expectedSha256+bind(path,expectedSha256,sha256,nonce)
    if (binary) return binaryStageReceipt(path,stageId,expectedSha256,sha256,parts?args.size:candidate.length)
    const stage=verifiedStage({path,stageId})
    if (stage.candidate!==sha256) fail('OPERATION_UNKNOWN')
    return {stageId,expectedSha256,sha256,diff:diff(decode(stage.data),content)}
  }
  if (id==='file.discard') {
    if (precondition?.present && !fs.lstatSync(location(args.path,args.stageId.slice(0,32)),{throwIfNoEntry:false}))
      return {discarded:true}
    fail('OPERATION_UNKNOWN')
  }
  const stage=verifiedStage(args)
  if (id==='file.recover' && precondition?.missing) {
    verifyRecoveryLink(recoveryProof(stage.folder,nonce),args.path,stage.original,stage.limit)
    return {recovered:true,sha256:stage.original,stageReviewRequired:true}
  }
  if (['file.apply','file.rollback'].includes(id) && stage.entries.includes(precondition?.held)) {
    const undo=id==='file.rollback', prior=undo?stage.candidate:stage.original
    const next=undo?stage.original:stage.candidate
    if (args.expectedSha256!==prior || (!undo && args.sha256!==next)) fail('OPERATION_UNKNOWN')
    snapshot(join(stage.folder,precondition.held),prior,stage.limit)
    snapshot(args.path,next,stage.limit)
    return {sha256:next,rolledBack:undo}
  }
  fail('OPERATION_UNKNOWN')
}

// The outcome is already durable. A changed target or stage requires manual review.
export function releaseRecoveryProof(intent) {
  try {
    if (createsFile(intent?.handler)) {
      fs.unlinkSync(verifyCreation(intent).proof)
      return
    }
    if (intent?.handler!=='file.recover') return
    const {args}=intent.request
    checkPath(args.path,false)
    const stage=verifiedStage(args), proof=recoveryProof(stage.folder,intent.nonce)
    verifyRecoveryLink(proof,args.path,stage.original,stage.limit)
    fs.unlinkSync(proof)
  } catch { /* Leave unverified evidence in the retained stage. */ }
}

const inventoryRoot=dirname(import.meta.dirname)
const inventoryProvider=join(inventoryRoot,'Sentionce.Service.exe')
const inventoryNode=join(inventoryRoot,'runtime','node.exe')
const inventoryFiles=[inventoryProvider,inventoryNode,import.meta.filename,
  join(inventoryRoot,'Sentionce.Service.dll'),
  join(inventoryRoot,'Sentionce.Service.deps.json'),
  join(inventoryRoot,'Sentionce.Service.runtimeconfig.json'),
  join(inventoryRoot,'System.Diagnostics.EventLog.dll'),
  join(inventoryRoot,'System.ServiceProcess.ServiceController.dll')]
let inventoryActive=0

// Discovery and execution both check the installed layout. Do not resolve a
// provider through the request, the current directory, PATH or the environment.
function inventoryUnavailable() {
  if (os.platform()!=='win32') return 'WINDOWS_REQUIRED'
  try {
    if (import.meta.dirname!==join(inventoryRoot,'src') || process.execPath!==inventoryNode)
      return 'WINDOWS_PROVIDER_REQUIRED'
    // Check shared ancestors once, then require real directories and regular files.
    checkPath(inventoryRoot,false)
    if (!fs.lstatSync(import.meta.dirname).isDirectory() || !fs.lstatSync(dirname(inventoryNode)).isDirectory())
      return 'WINDOWS_PROVIDER_REQUIRED'
    for (const name of inventoryFiles) {
      const stat=fs.lstatSync(name)
      if (!stat.isFile() || !stat.size || stat.nlink!==1 || relative(name,fs.realpathSync.native(name))!=='')
        return 'WINDOWS_PROVIDER_REQUIRED'
    }
  } catch { return 'WINDOWS_PROVIDER_REQUIRED' }
}

async function inventoryBytes(id,...selectors) {
  const reason=inventoryUnavailable()
  if (reason) fail(reason)
  if (inventoryActive>=2) fail('INVENTORY_BUSY')
  inventoryActive++
  try {
    return await new Promise((resolve,reject)=>{
      childProcess.execFile(inventoryProvider,['--inventory',id,...selectors.map(String)],{
        cwd:inventoryRoot,env:{},shell:false,windowsHide:true,encoding:'buffer',
        timeout:6000,killSignal:'SIGKILL',maxBuffer:512*1024
      },(error,stdout)=>error?reject(error):resolve(stdout))
    })
  } catch (error) {
    if (error.code==='ENOENT') fail('WINDOWS_PROVIDER_REQUIRED')
    if (error.code==='EPERM' || error.code==='EACCES') fail('ACCESS_DENIED')
    if (error.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER') fail('INVENTORY_INVALID_RESPONSE')
    if (error.killed) fail('INVENTORY_TIMEOUT')
    fail('INVENTORY_FAILED')
  } finally { inventoryActive-- }
}

const serviceStatuses=['Stopped','StartPending','StopPending','Running','ContinuePending','PausePending','Paused']

function inventoryRow(id,row) {
  if (!row || typeof row!=='object' || Object.keys(row).length!==2) return false
  if (id==='drive.list') return typeof row.root==='string' && /^[A-Z]:\\$/i.test(row.root) &&
    ['Fixed','Removable','CDRom','Ram'].includes(row.type)
  if (typeof row.name!=='string' || !/\P{White_Space}/u.test(row.name) || !row.name.isWellFormed() ||
      /[\x00-\x1f/\\]/.test(row.name)) return false
  if (id==='process.list') return Number.isInteger(row.pid) && row.pid>=0 && row.pid<=0x7fffffff
  return id==='service.list' && serviceStatuses.includes(row.status)
}

function validEventPage(items,offset,more) {
  const remaining=Math.max(0,1000-offset)
  if (items.length>remaining || (more && items.length===remaining)) return false
  // Exclusive upper bound also keeps consecutive Int64 IDs distinct above 2^53.
  let previous=1n<<63n
  for (const row of items) {
    if (!row || typeof row!=='object' || Object.keys(row).length!==5) return false
    const {recordId,eventId,level,timeUtc,provider}=row
    if (typeof recordId!=='string' || !/^[1-9][0-9]{0,18}$/.test(recordId)) return false
    const current=BigInt(recordId)
    if (current>=previous) return false
    previous=current
    if (!Number.isInteger(eventId) || eventId<0 || eventId>65535 ||
        (level!==null && (!Number.isInteger(level) || level<0 || level>255))) return false
    // Round-trip to reject non-UTC formats as well as normalized dates like February 30.
    if (typeof timeUtc!=='string' || timeUtc.length!==24 || timeUtc.startsWith('0000') ||
        !Number.isFinite(Date.parse(timeUtc)) || new Date(timeUtc).toISOString()!==timeUtc) return false
    if (typeof provider!=='string' || provider.length>256 || !provider.isWellFormed() ||
        !/[^\p{White_Space}\ufeff]/u.test(provider) || /\p{Cc}/u.test(provider)) return false
  }
  return true
}

async function inventoryResponse(id,...selectors) {
  const bytes=await inventoryBytes(id,...selectors)
  let data
  try { data=JSON.parse(decode(bytes)) }
  catch { fail('INVENTORY_INVALID_RESPONSE') }
  if (!data || typeof data!=='object') fail('INVENTORY_INVALID_RESPONSE')
  if (Object.keys(data).length===1 && (['ACCESS_DENIED','INVENTORY_FAILED'].includes(data.error) ||
      (['process.inspect','process.stop'].includes(id) && data.error==='PROCESS_NOT_FOUND') ||
      (id==='process.stop' && data.error==='PROCESS_STALE') ||
      (id==='service.inspect' && data.error==='SERVICE_NOT_FOUND'))) fail(data.error)
  return data
}

function validProcessStartedUtc(value) {
  if (typeof value!=='string' || value.length!==28 || value.startsWith('0000') ||
      !/^[0-9]{4}Z$/.test(value.slice(23))) return false
  const ms=value.slice(0,23)+'Z'
  return Number.isFinite(Date.parse(ms)) && new Date(ms).toISOString()===ms
}

function validProcessDetail({pid,name,startedUtc,workingSetBytes},requested) {
  if (pid!==requested || typeof name!=='string' || name.length>256 || !name.isWellFormed() ||
      !/[^\p{White_Space}\ufeff]/u.test(name) || /[\p{Cc}<>:"/\\|?*]/u.test(name)) return false
  if (typeof workingSetBytes!=='string' || !/^(0|[1-9][0-9]{0,18})$/.test(workingSetBytes) ||
      BigInt(workingSetBytes)>0x7fffffffffffffffn) return false
  return validProcessStartedUtc(startedUtc)
}

async function inventoryDetail(id,selector,{fitsResponse}={}) {
  const row=await inventoryResponse(id,selector)
  const matches=id==='process.inspect' ? validProcessDetail(row,selector) :
    row.name===selector && serviceStatuses.includes(row.status) &&
    typeof row.canStop==='boolean' && typeof row.canPauseAndContinue==='boolean'
  if (!matches || Object.keys(row).length!==4) fail('INVENTORY_INVALID_RESPONSE')
  if (fitsResponse && !fitsResponse(row)) fail('RESULT_TOO_LARGE')
  return row
}

function stopProcess({pid,startedUtc}) {
  if (!validProcessStartedUtc(startedUtc)) fail('INVALID_INPUT')
  return async()=>{
    let row
    try { row=await inventoryResponse('process.stop',pid,startedUtc) }
    catch (error) {
      // The provider emits these only before TerminateProcess on its pinned handle.
      if (['PROCESS_NOT_FOUND','PROCESS_STALE'].includes(error?.code))
        throw new FileGuardRefusal(error.code)
      throw error
    }
    if (!row || typeof row!=='object' || Object.keys(row).length!==3 ||
        row.pid!==pid || row.startedUtc!==startedUtc || row.exited!==true)
      fail('INVENTORY_INVALID_RESPONSE')
    return row
  }
}

async function inventory(id,{offset=0,limit=25},{fitsResponse}={}) {
  const data=await inventoryResponse(id,offset,limit)
  const {items,more}=data
  if (Object.keys(data).length!==2 || !Array.isArray(items) || items.length>limit ||
      typeof more!=='boolean' || (more && !items.length)) fail('INVENTORY_INVALID_RESPONSE')
  const events=id==='event.system' || id==='event.application'
  if (events ? !validEventPage(items,offset,more) : !items.every(row=>inventoryRow(id,row)))
    fail('INVENTORY_INVALID_RESPONSE')
  return boundedInventoryPage(items,offset,more,fitsResponse)
}

function boundedInventoryPage(items,offset,more,fitsResponse) {
  // Once the full page is too large, every shorter page has a numeric continuation.
  const full={items,nextOffset:more?offset+items.length:null}
  if (!fitsResponse || fitsResponse(full)) return full
  let low=1,high=items.length-1,best
  while (low<=high) {
    const count=Math.floor((low+high)/2)
    const page={items:items.slice(0,count),nextOffset:offset+count}
    if (fitsResponse(page)) {
      best=page
      low=count+1
    } else high=count-1
  }
  if (!best) fail('RESULT_TOO_LARGE')
  return best
}

function inventoryDetailTool(id,title,description,key,spec) {
  return {...tool(id,title,description,{[key]:spec},[key],(args,context)=>inventoryDetail(id,args[key],context)),
    unavailable:inventoryUnavailable}
}

function inventoryTool(id,title,fields) {
  const properties={offset:{...integer(1000000,0),default:0},limit:{...limit,default:25}}
  const description='List '+fields+' from a fresh local snapshot. Continue with nextOffset until null.'
  return {...tool(id,title,description,properties,[],(args,context)=>inventory(id,args,context)),
    unavailable:inventoryUnavailable}
}

function compareOrdinal(left,right) {
  if (left<right) return -1
  if (left>right) return 1
  return 0
}

function listNetwork({offset=0,limit=25},{fitsResponse}={}) {
  let interfaces
  try { interfaces=os.networkInterfaces() }
  catch (error) {
    const permissionCodes=['EACCES','EPERM']
    // Linux may surface a positive errno without its symbolic name.
    const linuxPermissionErrno=process.platform==='linux' && error.code==='ERR_SYSTEM_ERROR' &&
      error.syscall==='uv_interface_addresses' &&
      [os.constants.errno.EACCES,os.constants.errno.EPERM].includes(Math.abs(error.errno))
    if (permissionCodes.includes(error.code) || permissionCodes.includes(error.info?.code) ||
        linuxPermissionErrno) fail('ACCESS_DENIED')
    throw error
  }
  const rows=Object.entries(interfaces).flatMap(([name,addresses])=>
    addresses.map(({address,family,internal})=>({name,address,family,internal})))
  rows.sort((left,right)=>compareOrdinal(left.name,right.name) ||
    compareOrdinal(left.address,right.address) || compareOrdinal(left.family,right.family) ||
    compareOrdinal(left.internal,right.internal))

  const items=rows.slice(offset,offset+limit)
  return boundedInventoryPage(items,offset,offset+items.length<rows.length,fitsResponse)
}

function mediaSnapshot(path,fd) {
  try { return currentLog(path,fd) }
  catch (error) {
    if (error.code==='LOG_CHANGED') fail('FILE_CHANGED')
    throw error
  }
}

function checkJpegTables(header,offset,end,marker) {
  if (offset===end) fail('INVALID_MEDIA')
  while (offset<end) {
    const selector=header[offset++]
    const type=selector>>4
    if (type>1 || (selector&15)>3) fail('INVALID_MEDIA')
    if (marker===0xdb) {
      // DQT has 64 entries, each one or two bytes depending on precision.
      offset+=type?128:64
    } else if (marker===0xc4) {
      // DHT lists the symbol counts for code lengths 1 through 16.
      if (offset+16>end) fail('INVALID_MEDIA')
      let symbols=0
      for (let i=0;i<16;i++) symbols+=header[offset++]
      if (!symbols || symbols>256) fail('INVALID_MEDIA')
      offset+=symbols
    } else {
      // Each DAC selector has one conditioning byte.
      offset++
    }
  }
  if (offset!==end) fail('INVALID_MEDIA')
}

function jpegFrame(header,offset,length,marker) {
  if (length<8) fail('INVALID_MEDIA')
  const height=header.readUInt16BE(offset+3), width=header.readUInt16BE(offset+5)
  const components=header[offset+7]
  if (!width || !height || !components || length!==8+3*components) fail('INVALID_MEDIA')
  const ids=new Set()
  for (let i=offset+8;i<offset+length;i+=3) {
    const id=header[i], h=header[i+1]>>4, v=header[i+1]&15
    if (ids.has(id) || !h || h>4 || !v || v>4 || header[i+2]>3) fail('INVALID_MEDIA')
    ids.add(id)
  }
  if (header[offset+2]!==8) fail('UNSUPPORTED_MEDIA')
  return {format:'jpeg',width,height,progressive:marker===0xc2}
}

function inspectJpeg({path}) {
  return file(path,fd=>{
    const {size,version}=mediaSnapshot(path,fd)
    const count=Math.min(size,256*1024)
    const header=bytes(fd,0,count)
    if (header.length!==count || mediaSnapshot(path,fd).version!==version) fail('FILE_CHANGED')
    if (header[0]!==0xff || header[1]!==0xd8) fail('UNSUPPORTED_MEDIA')

    // Walk complete marker segments only. APP/COM payloads can contain embedded JPEGs.
    let offset=2
    while (offset<header.length) {
      if (header[offset++]!==0xff) fail('INVALID_MEDIA')
      while (header[offset]===0xff) offset++
      const marker=header[offset++]
      if (offset+2>header.length) fail('INVALID_MEDIA')
      const length=header.readUInt16BE(offset)
      if (length<2 || offset+length>header.length) fail('INVALID_MEDIA')
      if (marker>=0xc0 && marker<=0xc2) return jpegFrame(header,offset,length,marker)
      if ([0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf,0xde,0xf7].includes(marker))
        fail('UNSUPPORTED_MEDIA')
      // Only tables, restart interval, application data and comments can precede the frame.
      const application=marker>=0xe0 && marker<=0xef
      if (marker===0xc4 || marker===0xcc || marker===0xdb)
        checkJpegTables(header,offset+2,offset+length,marker)
      else if (marker===0xdd) {
        if (length!==4) fail('INVALID_MEDIA')
      } else if (!application && marker!==0xfe) fail('INVALID_MEDIA')
      offset+=length
    }
    fail('INVALID_MEDIA')
  })
}

function wavMetadata(fd,size) {
  const riff=bytes(fd,0,Math.min(size,12))
  if (riff.toString('latin1',0,4)!=='RIFF') fail('UNSUPPORTED_MEDIA')
  if (riff.length<12) fail('INVALID_MEDIA')
  if (riff.toString('latin1',8,12)!=='WAVE') fail('UNSUPPORTED_MEDIA')
  if (riff.readUInt32LE(4)+8!==size) fail('INVALID_MEDIA')

  // Count skipped metadata against the header limit. Seek over audio samples
  // while still checking the pad byte and any chunks following the audio.
  let remaining=256*1024-12
  let channels,sampleRate,bitsPerSample,blockAlign,dataBytes
  for (let offset=12;offset<size;) {
    if (size-offset<8 || remaining<8) fail('INVALID_MEDIA')
    const chunk=bytes(fd,offset,8)
    if (chunk.length!==8) fail('FILE_CHANGED')
    const id=chunk.toString('latin1',0,4), length=chunk.readUInt32LE(4)
    offset+=8
    const end=offset+length, pad=length%2
    remaining-=8+pad+(id==='data'?0:length)
    if (end+pad>size || remaining<0) fail('INVALID_MEDIA')
    if (pad && bytes(fd,end,1)[0]!==0) fail('INVALID_MEDIA')
    if (id==='fmt ') {
      if (blockAlign!==undefined || length<16) fail('INVALID_MEDIA')
      const fmt=bytes(fd,offset,Math.min(length,18))
      if (fmt.length!==Math.min(length,18)) fail('FILE_CHANGED')
      if (fmt.readUInt16LE(0)!==1) fail('UNSUPPORTED_MEDIA')
      if (length!==16 && (length!==18 || fmt.readUInt16LE(16)!==0)) fail('INVALID_MEDIA')
      channels=fmt.readUInt16LE(2)
      sampleRate=fmt.readUInt32LE(4)
      const byteRate=fmt.readUInt32LE(8)
      blockAlign=fmt.readUInt16LE(12)
      bitsPerSample=fmt.readUInt16LE(14)
      if (!channels || !sampleRate || !bitsPerSample) fail('INVALID_MEDIA')
      if (![8,16,24,32].includes(bitsPerSample)) fail('UNSUPPORTED_MEDIA')
      if (blockAlign!==channels*bitsPerSample/8 || byteRate!==sampleRate*blockAlign)
        fail('INVALID_MEDIA')
    } else if (id==='data') {
      if (!blockAlign || dataBytes!==undefined || length%blockAlign) fail('INVALID_MEDIA')
      dataBytes=length
    }
    offset=end+pad
  }
  if (dataBytes===undefined) fail('INVALID_MEDIA')
  return {format:'wav',channels,sampleRate,bitsPerSample,dataBytes}
}

function inspectWav({path}) {
  return file(path,fd=>{
    const {version,size}=mediaSnapshot(path,fd)
    try { return wavMetadata(fd,size) }
    finally {
      if (mediaSnapshot(path,fd).version!==version) fail('FILE_CHANGED')
    }
  })
}

const dockerMaxBytes=4*1024*1024
const dockerStates=new Set(['created','restarting','running','removing','paused','exited','dead'])
const dockerId=/^[0-9a-f]{64}$/
const dockerName=/^\/([A-Za-z0-9][A-Za-z0-9_.-]*)$/

function dockerSocket() {
  switch (os.platform()) {
    case 'win32': return '\\\\.\\pipe\\docker_engine'
    case 'linux': return '/var/run/docker.sock'
  }
}

async function dockerBytes() {
  const socketPath=dockerSocket()
  if (!socketPath) fail('DOCKER_UNAVAILABLE')
  const signal=AbortSignal.timeout(5000)
  let abortPending
  try {
    const response=await new Promise((resolve,reject)=>{
      const request=http.request({socketPath,path:'/containers/json?all=1',method:'GET',
        agent:false,maxHeaderSize:8192,signal},incoming=>{
        incoming.on('error',reject)
        resolve(incoming)
      })
      request.on('error',reject)
      request.once('close',reject)
      abortPending=reject
      signal.addEventListener('abort',abortPending,{once:true})
      request.end()
    })
    try {
      if (response.statusCode===401 || response.statusCode===403) fail('ACCESS_DENIED')
      if (response.statusCode!==200) fail('DOCKER_INVALID_RESPONSE')
      const length=response.headers['content-length']
      const encoding=response.headers['content-encoding']
      if (length!==undefined && (typeof length!=='string' || !/^[0-9]+$/.test(length) ||
          Number(length)>dockerMaxBytes)) fail('DOCKER_INVALID_RESPONSE')
      if (encoding!==undefined && encoding.toLowerCase()!=='identity') fail('DOCKER_INVALID_RESPONSE')
      const body=Buffer.allocUnsafe(length===undefined?dockerMaxBytes:Number(length))
      let received=0
      for await (const chunk of response) {
        if (!Buffer.isBuffer(chunk) || chunk.length>body.length-received) fail('DOCKER_INVALID_RESPONSE')
        received+=chunk.copy(body,received)
      }
      if (!response.complete || (length!==undefined && received!==body.length)) fail('DOCKER_INVALID_RESPONSE')
      return body.subarray(0,received)
    } finally {
      response.destroy()
    }
  } catch (error) {
    if (signal.aborted || error?.code==='ETIMEDOUT') fail('DOCKER_TIMEOUT')
    if (['EACCES','EPERM','ACCESS_DENIED'].includes(error?.code)) fail('ACCESS_DENIED')
    if (['ENOENT','ECONNREFUSED'].includes(error?.code)) fail('DOCKER_UNAVAILABLE')
    fail('DOCKER_INVALID_RESPONSE')
  } finally {
    if (abortPending) signal.removeEventListener('abort',abortPending)
  }
}

async function listDocker({offset=0,limit=25},{fitsResponse}={}) {
  const body=await dockerBytes()
  let containers
  try { containers=JSON.parse(decode(body)) }
  catch { fail('DOCKER_INVALID_RESPONSE') }
  if (!Array.isArray(containers)) fail('DOCKER_INVALID_RESPONSE')
  const rows=containers.map(container=>{
    if (!container || typeof container!=='object') fail('DOCKER_INVALID_RESPONSE')
    const {Id,Names,State}=container
    const name=Array.isArray(Names) && typeof Names[0]==='string' && dockerName.exec(Names[0])
    if (typeof Id!=='string' || !dockerId.test(Id) || !name || !dockerStates.has(State))
      fail('DOCKER_INVALID_RESPONSE')
    return {id:Id,name:name[1],state:State}
  })
  rows.sort((left,right)=>compareOrdinal(left.id,right.id))
  for (let index=1;index<rows.length;index++) {
    if (rows[index].id===rows[index-1].id) fail('DOCKER_INVALID_RESPONSE')
  }
  const items=rows.slice(offset,offset+limit)
  return boundedInventoryPage(items,offset,offset+items.length<rows.length,fitsResponse)
}

// The callback is supplied by the installation, never by tool arguments.
// Discovery checks the same canonical URL as execution, without network access.
function webEndpoint({getWebEndpoint}={}) {
  try {
    const value=getWebEndpoint?.()
    if (typeof value!=='string' || value.length>512 ||
        !/^https:\/\/[a-z0-9.-]+\/(?:[a-zA-Z0-9._~-]+\/)*[a-zA-Z0-9._~-]*$/.test(value)) return
    const url=URL.parse(value)
    if (!url || url.href!==value || url.hostname.length>253 ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/.test(url.hostname) ||
        /\.(?:localhost|local|localdomain|home|lan|internal|intranet|corp|arpa|onion|invalid|test|example|alt)$/.test(url.hostname))
      return
    return url
  } catch { return undefined }
}

// Exclude private, shared, loopback, link-local, infrastructure, documentation,
// benchmarking, multicast and reserved IPv4 ranges, including special anycasts.
const webBlocked=new BlockList()
for (const [network,bits] of [
  ['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['168.63.129.16',32],
  ['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.31.196.0',24],
  ['192.52.193.0',24],['192.88.99.0',24],['192.168.0.0',16],['192.175.48.0',24],
  ['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]
]) webBlocked.addSubnet(network,bits)

let webActive=0
function webStatus(args,context) {
  const url=webEndpoint(context)
  if (!url) fail('WEB_NOT_CONFIGURED')
  const {signal}=context
  if (signal?.aborted) fail('WEB_REQUEST_FAILED')
  if (webActive>=2) fail('WEB_BUSY')
  const started=performance.now()
  const {hostname,pathname}=url
  return new Promise((resolve,reject)=>{
    let request, finished=false, resolving=true
    const timeout=()=>finish('WEB_TIMEOUT')
    const abort=()=>finish('WEB_REQUEST_FAILED')
    const timer=setTimeout(timeout,5000)
    signal?.addEventListener('abort',abort,{once:true})
    webActive++
    function stop(stream) {
      try { stream?.destroy() } catch { /* Never expose transport diagnostics. */ }
    }
    function finish(code,result) {
      if (finished) return
      finished=true
      clearTimeout(timer)
      signal?.removeEventListener('abort',abort)
      // getaddrinfo cannot be cancelled. Keep its slot until the callback drains.
      if (!resolving) webActive--
      stop(request)
      if (code) reject(Object.assign(new Error(code),{code}))
      else resolve(result)
    }
    function failure(error) {
      if (error?.code==='ETIMEDOUT') timeout()
      else if (typeof error?.code==='string' && error.code.startsWith('HPE_')) finish('WEB_INVALID_RESPONSE')
      else abort()
    }
    function response(incoming) {
      try {
        incoming.on('error',failure)
        const elapsedMs=Math.floor(performance.now()-started)
        if (elapsedMs>=5000) return timeout()
        if (incoming.socket?.authorized!==true) return abort()
        const tls=incoming.socket.getProtocol?.(), statusCode=incoming.statusCode
        if (!['TLSv1.2','TLSv1.3'].includes(tls) || !Number.isInteger(statusCode) ||
            statusCode<200 || statusCode>599) return finish('WEB_INVALID_RESPONSE')
        finish(null,{statusCode,tls,elapsedMs})
      } catch { finish('WEB_INVALID_RESPONSE') }
      finally { stop(incoming) }
    }
    function resolved(error,answers) {
      if (!resolving) return
      resolving=false
      if (finished) { webActive--; return }
      if (performance.now()-started>=5000 || error?.code==='ETIMEDOUT') return timeout()
      if (error || !Array.isArray(answers) || !answers.length) return finish('WEB_ADDRESS_UNAVAILABLE')
      let address
      for (const row of answers) {
        const ip=row?.address
        if (row?.family!==4 || typeof ip!=='string' || !isIPv4(ip) || webBlocked.check(ip))
          return finish('WEB_ADDRESS_UNAVAILABLE')
        address??=ip
      }
      if (webEndpoint(context)?.href!==url.href) return finish('WEB_NOT_CONFIGURED')
      if (finished || performance.now()-started>=5000) return timeout()
      // Preserve the saved DNS name for SNI, Host and certificate verification.
      function lookup(name,options,callback) {
        if (name!==hostname) return callback(new Error('WEB_REQUEST_FAILED'))
        if (options.all) return callback(null,[{address,family:4}])
        callback(null,address,4)
      }
      try {
        request=https.request({hostname,servername:hostname,port:443,path:pathname,method:'HEAD',
          family:4,autoSelectFamily:false,lookup,agent:false,minVersion:'TLSv1.2',
          rejectUnauthorized:true,maxHeaderSize:8192},response)
        request.on('error',failure)
        request.once('close',abort)
        request.once('timeout',timeout)
        request.once('upgrade',(_,socket)=>{
          finish('WEB_INVALID_RESPONSE')
          stop(socket)
        })
        if (finished) stop(request)
        else request.end()
      } catch (error) { failure(error) }
    }
    try { dns.lookup(hostname,{family:4,all:true},resolved) }
    catch (error) { resolved(error) }
  })
}

export const tools=[
  {...tool('web.status','Saved endpoint response','Check the saved endpoint with one anonymous HTTPS HEAD request. Report transport response only, without authentication or redirects.',{},[],webStatus),
    unavailable:context=>webEndpoint(context)?undefined:'WEB_NOT_CONFIGURED'},
  {...tool('docker.list','List Docker containers','List local Docker container names, IDs and states, including stopped containers. Continue with nextOffset until null.',{offset:{...integer(1000000,0),default:0},limit:{...limit,default:25}},[],listDocker),
    unavailable:()=>dockerSocket()?undefined:'DOCKER_UNAVAILABLE'},
  tool('media.wav','Inspect WAV header','Read PCM channels, sample rate, bit depth and data size without reading samples. Metadata is limited to 256 KiB.',{path},['path'],inspectWav),
  tool('media.jpeg','Inspect JPEG header','Read dimensions and progressive status from an 8-bit JPEG frame header within 256 KiB without decoding the image.',{path},['path'],inspectJpeg),
  tool('network.list','List network interfaces','List local interface names and addresses from a fresh snapshot. Continue with nextOffset until null.',{offset:{...integer(1000000,0),default:0},limit:{...limit,default:25}},[],listNetwork),
  tool('system.info','System information','Inspect operating system, CPU and memory.',{},[],()=>({
    platform:os.platform(),release:os.release(),arch:os.arch(),cpus:os.availableParallelism(),
    totalBytes:os.totalmem(),freeBytes:os.freemem(),uptimeSeconds:os.uptime()
  })),
  tool('drive.inspect','Inspect drive space','Report filesystem capacity for an existing directory in decimal byte strings.',{path},['path'],({path})=>{
    if (!fs.lstatSync(path).isDirectory()) fail('NOT_DIRECTORY')
    const {frsize,bsize,blocks,bfree,bavail}=fs.statfsSync(path,{bigint:true})
    // Older runtimes only expose bsize. Keep large byte counts exact on the wire.
    const unit=frsize || bsize
    if (unit<=0n || blocks<0n || bfree<0n) fail('IO_ERROR')
    return {totalBytes:String(blocks*unit),freeBytes:String(bfree*unit),availableBytes:String(bavail*unit)}
  }),
  tool('file.inspect','Inspect file','Get file or directory metadata and modification time.',{path},['path'],({path})=>{
    const stat=fs.lstatSync(path)
    return {type:kind(stat),size:stat.size,modified:stat.mtime.toISOString()}
  }),
  tool('file.read','Read file range','Read bytes at offset, default 8192. UTF-8 stops at a whole character. Advance by bytes returned. Use base64 for raw bytes.',{
    path,offset:integer(Number.MAX_SAFE_INTEGER,0),length:integer(65536),
    encoding:{...string(6),enum:['utf8','base64']}
  },['path'],read),
  tool('file.hash','Hash file','Compute the SHA-256 digest of a regular file.',{path},['path'],hash),
  tool('log.read','Read filtered log lines','Read complete UTF-8 lines with optional literal and severity filters.',logProperties,['path'],readLog),
  tool('file.find','Find file content','Find overlapping zero-based byte offsets of case-sensitive literal UTF-8 in a regular file. Continue even on empty pages until eof.',{path,query:string(256),maxBytes:{...integer(65536),default:16384,description:'Candidate byte positions per page.'},limit:{...limit,default:50},cursor:{...string(146),description:'Continuation for the same path, query and unchanged file.'}},['path','query'],findFile),
  tool('media.inspect','Inspect image header','Read PNG or GIF format and pixel dimensions from up to 33 header bytes without decoding or validating the full image.',{path},['path'],inspectMedia),
  {...tool('git.status','Git checkout status','Count staged, modified, untracked and conflicted paths in a bounded local SHA-1 checkout snapshot.',{path},['path'],gitStatus),unavailable:gitUnavailable},
  tool('git.head','Git checkout identity','Read the current branch and commit ID from a local Git checkout.',{path},['path'],gitHead),
  tool('directory.list','List directory','List up to 100 immediate entries.',{path,limit},['path'],walk),
  tool('file.search','Search filenames','Find names containing query recursively, scanning up to 4096 entries.',
    {path,query:string(256),limit},['path','query'],walk),
  tool('file.assemble_binary','Assemble binary file','Create an absent file over 1 MiB and up to 16 MiB from numbered sibling parts in a stable private directory. Verify SHA-256 and retain all parts.',
    {path,size:integer(maxAssembly,maxEdit+1),sha256:expectedSha256},
    ['path','size','sha256'],createBinary,false),
  tool('file.create_binary','Create binary file','Create an absent file in a stable, private directory. Use canonical padded base64 up to 1 MiB decoded. Verify SHA-256. Never replace.',
    {path,contentBase64:string(4*Math.ceil(maxEdit/3),0),sha256:expectedSha256},
    ['path','contentBase64','sha256'],createBinary,false),
  tool('file.stage_binary_parts','Stage binary replacement from parts','Stage a 1 MiB through 16 MiB replacement for an existing file from verified numbered sibling parts. Verify both hashes and retain all parts.',
    {path,size:integer(maxAssembly,maxEdit),sha256:expectedSha256,expectedSha256},
    ['path','size','sha256','expectedSha256'],stageBinaryParts,false),
  tool('file.stage_binary','Stage binary replacement','Stage a replacement for an existing file using canonical padded base64. Limit both files to 1 MiB each. Verify both hashes and return metadata only.',
    {path,contentBase64:string(4*Math.ceil(maxEdit/3),0),expectedSha256,sha256:expectedSha256},
    ['path','contentBase64','expectedSha256','sha256'],stageBinary,false),
  tool('file.stage','Stage file edit','Preview UTF-8 replacement up to 1 MiB. Retains original and candidate in a sibling directory.',
    {path,content:string(maxEdit,0),expectedSha256},['path','content','expectedSha256'],stage,false),
  tool('file.apply','Apply file edit','Verify hashes, move the original aside and exclusively link the new file. The path is briefly absent. Requires hardlinks.',
    {path,stageId,expectedSha256,sha256:expectedSha256},['path','stageId','expectedSha256','sha256'],commit,false),
  tool('file.rollback','Roll back file edit','Restore original bytes if the current file matches the applied SHA-256.',
    {path,stageId,expectedSha256},['path','stageId','expectedSha256'],args=>commit(args,true),false),
  tool('file.recover','Recover interrupted file edit','Restore the verified original only when the target is missing after an interrupted move. Retains the stage for manual review and cleanup.',
    {path,stageId},['path','stageId'],recover,false),
  tool('file.discard','Discard staged edit','Permanently delete this verified stage and its rollback copy, leaving the target unchanged.',
    {path,stageId},['path','stageId'],discard,false),
  inventoryDetailTool('process.inspect','Inspect Windows process','Read the current process name, UTC start time and working set in bytes for one local PID.',
    'pid',integer(0x7fffffff)),
  {...tool('process.stop','Stop exact Windows process','Terminate the local process only when its PID and UTC start time still match a fresh process.inspect result, then confirm exit.',
    {pid:integer(0x7fffffff),startedUtc:processStartedUtc},['pid','startedUtc'],stopProcess,false),
    unavailable:inventoryUnavailable},
  inventoryDetailTool('service.inspect','Inspect Windows service','Read the current status and supported controls for one exact, case-sensitive local service key.',
    'name',{...string(256),pattern:'^[A-Za-z0-9._-]+$'}),
  inventoryTool('event.system','List Windows System events','metadata for up to 1000 recent Windows System events (newest first)'),
  inventoryTool('event.application','List Windows Application events','metadata for up to 1000 recent Windows Application events (newest first)'),
  inventoryTool('drive.list','List Windows drives','drive roots and types'),
  inventoryTool('process.list','List Windows processes','process IDs and names'),
  inventoryTool('service.list','List Windows services','service names and statuses')
]
