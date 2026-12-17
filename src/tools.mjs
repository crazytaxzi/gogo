import fs from 'node:fs'
import * as os from 'node:os'
import { dirname, join, normalize, parse, relative, sep, isAbsolute } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'

const maxEdit = 1024 * 1024
const digest = data => createHash('sha256').update(data).digest('hex')
const random = () => randomBytes(16).toString('hex')
function fail(code) { throw Object.assign(new Error(code), {code}) }

// Only a guard in the read-only preparation phase may finalize a failed write.
export class FileGuardRefusal extends Error {
  constructor(code) { super(code); this.code=code }
}
const guardCodes=new Set(['INVALID_INPUT','UNSAFE_PATH','NOT_FILE','FILE_TOO_LARGE','HASH_MISMATCH',
  'NO_CHANGE','INVALID_UTF8','UNSAFE_STAGE','UNSAFE_TARGET','EEXIST','ENOENT','ENOTDIR','EACCES','EPERM'])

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
    if (part.startsWith('.twin-')) fail('UNSAFE_PATH')
    current=join(current,part)
    if (allowMissing && current===name) continue
    if (fs.lstatSync(current).isSymbolicLink()) fail('UNSAFE_PATH')
  }
}

function tool(id,title,description,properties,required,action,readOnly=true) {
  const inputSchema={type:'object',properties,required,additionalProperties:false}
  return {id,title,description,handler:id,inputSchema,readOnly,async invoke(args,context) {
    let perform
    try {
      validate(args,inputSchema,id==='file.discard' || id==='file.recover')
      if (readOnly) return action(args,context)
      // Write handlers prepare synchronously and return the first mutating step.
      perform=(id==='file.stage' || id==='file.recover')?action(args,context?.nonce):action(args)
      return perform()
    } catch (err) {
      const code=/^[A-Z][A-Z0-9_]*$/.test(err?.code) ? err.code : 'IO_ERROR'
      if (!readOnly && !perform && guardCodes.has(code)) throw new FileGuardRefusal(code)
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
    return decode(data)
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

function read({path,offset=0,length=8192,encoding='utf8'}) {
  return file(path,(fd,{size})=>{
    const buf=bytes(fd,Math.min(offset,size),length)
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
        const pending=bytes(fd,offset+count,width)
        if (pending.length!==width) fail('INVALID_UTF8')
        decode(pending)
        if (!count) fail('RANGE_TOO_SMALL')
      }
    }
    return {offset,encoding,size,bytes:count,eof:offset+count>=size,data}
  })
}
function hash({path}) {
  return file(path,(fd,{size,mtimeMs})=>{
    const hasher=createHash('sha256')
    for (let i=0;i<size;i+=maxEdit) {
      const chunk=bytes(fd,i,Math.min(maxEdit,size-i))
      if (!chunk.length) fail('FILE_CHANGED')
      hasher.update(chunk)
    }
    const end=fs.fstatSync(fd)
    if (end.size!==size || end.mtimeMs!==mtimeMs) fail('FILE_CHANGED')
    return {size,sha256:hasher.digest('hex')}
  })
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

function snapshot(name,expected) {
  return file(name,(fd,stat)=>{
    if (stat.size>maxEdit) fail('FILE_TOO_LARGE')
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
const location=(path,nonce)=>join(dirname(path),'.twin-'+nonce)
function stage({path,content,expectedSha256},nonce=random()) {
  const candidate=Buffer.from(content)
  if (candidate.length>maxEdit) fail('FILE_TOO_LARGE')
  const {data}=snapshot(path,expectedSha256)
  const sha256=digest(candidate)
  if (sha256===expectedSha256) fail('NO_CHANGE')
  const summary=diff(decode(data),content)
  const folder=location(path,nonce)
  const stageId=nonce+expectedSha256+binding(path,expectedSha256,sha256,nonce)
  return ()=>{
    fs.mkdirSync(folder,{mode:0o700})
    try {
      save(join(folder,'original'),data)
      save(join(folder,'candidate'),candidate)
      snapshot(join(folder,'candidate'),sha256)
      snapshot(join(folder,'original'),expectedSha256)
      return {stageId,expectedSha256,sha256,diff:summary}
    } catch (err) {
      fs.rmSync(folder,{recursive:true,force:true})
      throw err
    }
  }
}

// Retain displaced inodes until explicit discard. A process with an older
// writable descriptor can continue editing them after installation.
function heldName(folder,stat,expected) {
  return 'held-'+digest(JSON.stringify([folder,stat.dev,stat.ino,expected]))
}
function replacementTarget(path,expected) {
  const {stat}=snapshot(path,expected)
  if (stat.nlink!==1 || (stat.mode & 0o7000) || (process.getuid && stat.uid!==process.getuid()))
    fail('UNSAFE_TARGET')
  fs.accessSync(path,fs.constants.W_OK)
  return stat
}
function replace(path,folder,data,expected,next) {
  const tmp=join(folder,random())
  save(tmp,data)
  try {
    snapshot(tmp,next)
    const probe=join(folder,random())
    fs.linkSync(tmp,probe)
    fs.unlinkSync(probe)
    const stat=replacementTarget(path,expected)
    if (process.getuid && stat.gid!==fs.statSync(tmp).gid) fail('UNSAFE_TARGET')
    fs.chmodSync(tmp,stat.mode & 0o777)
    const held=join(folder,'held-'+random())
    // The target is briefly absent. No rename ever replaces a live target.
    fs.renameSync(path,held)
    try {
      const moved=snapshot(held,expected).stat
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
      snapshot(held,expected)
      const checked=join(folder,heldName(folder,stat,expected))
      fs.linkSync(held,checked)
      fs.unlinkSync(held)
    } catch { fail('RECOVERY_REQUIRED') }
  } finally { fs.rmSync(tmp,{force:true}) }
}
function commit({path,stageId,expectedSha256,sha256},undo=false) {
  const nonce=stageId.slice(0,32), original=stageId.slice(32,96)
  const candidate=undo?expectedSha256:sha256
  if ((!undo && original!==expectedSha256) ||
      stageId.slice(96)!==binding(path,original,candidate,nonce)) fail('HASH_MISMATCH')
  const folder=location(path,nonce)
  if (!fs.lstatSync(folder).isDirectory()) fail('UNSAFE_PATH')
  const old=snapshot(join(folder,'original'),original).data
  const edited=snapshot(join(folder,'candidate'),candidate).data
  const next=undo?original:candidate
  // Reject a stale target before creating a temporary file. replace checks again
  // immediately before the move so a concurrent edit is still detected.
  replacementTarget(path,expectedSha256)
  return ()=>{
    replace(path,folder,undo?old:edited,expectedSha256,next)
    try { snapshot(path,next) }
    catch {
      try {
        replace(path,folder,undo?edited:old,next,expectedSha256)
        snapshot(path,expectedSha256)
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
  for (const name of [old,edited]) {
    const stat=fs.lstatSync(name)
    if (!stat.isFile() || !owned(stat) || stat.nlink!==1 || stat.size>maxEdit) fail('UNSAFE_STAGE')
  }
  const {data}=snapshot(old,original)
  const candidate=file(edited,(fd,stat)=>digest(bytes(fd,0,Math.min(stat.size,maxEdit))))
  if (stageId.slice(96)!==binding(path,original,candidate,nonce)) fail('HASH_MISMATCH')
  return {folder,entries,old,edited,original,candidate,data}
}

// Read both identities from open descriptors without rounding Windows file IDs.
function verifyRecoveryLink(proof,path,original) {
  file(proof,proofFd=>file(path,(targetFd,stat)=>{
    const source=fs.fstatSync(proofFd,{bigint:true}), target=fs.fstatSync(targetFd,{bigint:true})
    if (!source.ino || source.dev!==target.dev || source.ino!==target.ino ||
        target.nlink!==2n || stat.size>maxEdit) fail('OPERATION_UNKNOWN')
    const data=bytes(targetFd,0,stat.size)
    if (data.length!==stat.size || digest(data)!==original) fail('OPERATION_UNKNOWN')
  }))
}
const recoveryProof=(folder,nonce)=>join(folder,'recovery-'+nonce)

function recover(args,nonce) {
  const {path}=args
  if (fs.lstatSync(path,{throwIfNoEntry:false})) fail('EEXIST')
  const {folder,entries,original,candidate,data}=verifiedStage(args)
  const pending=entries.filter(name=>/^held-[a-f0-9]{32}$/.test(name))
  if (pending.length!==1) fail('UNSAFE_STAGE')
  const displaced=join(folder,pending[0])
  const stat=fs.lstatSync(displaced)
  if (!stat.isFile() || stat.nlink!==1 || stat.size>maxEdit || (stat.mode & 0o7000) ||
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
      snapshot(tmp,original)
      if (process.getuid && fs.statSync(tmp).gid!==stat.gid) fail('UNSAFE_STAGE')
      fs.chmodSync(tmp,stat.mode & 0o777)
      fs.linkSync(tmp,path)
      linked=true
      try { verifyRecoveryLink(tmp,path,original) }
      catch { fail('RECOVERY_REQUIRED') }
    } finally {
      if (!nonce || !linked) fs.unlinkSync(tmp)
    }
    return {recovered:true,sha256:original,stageReviewRequired:true}
  }
}

function discard(args) {
  const {folder,entries,old,edited,original,candidate}=verifiedStage(args)
  const held=entries.filter(name=>name!=='original' && name!=='candidate')
  if (held.some(name=>!/^held-[a-f0-9]{64}$/.test(name))) fail('UNSAFE_STAGE')
  for (const name of held) {
    const staged=join(folder,name)
    const stat=fs.lstatSync(staged)
    if (!stat.isFile() || stat.nlink!==1 || (process.getuid && stat.uid!==process.getuid()))
      fail('UNSAFE_STAGE')
    const expected=[original,candidate].find(hash=>heldName(folder,stat,hash)===name)
    if (!expected) fail('UNSAFE_STAGE')
    snapshot(staged,expected)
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
  if (!['file.apply','file.rollback','file.recover','file.discard'].includes(id)) return null
  try {
    checkPath(args.path,id==='file.recover' || id==='file.discard')
    const stage=verifiedStage(args)
    if (id==='file.discard') return {present:true}
    if (id==='file.recover') return {missing:!fs.lstatSync(args.path,{throwIfNoEntry:false}) &&
      stage.entries.some(n=>/^held-[a-f0-9]{32}$/.test(n))}
    const {stat}=snapshot(args.path,args.expectedSha256)
    return {held:heldName(stage.folder,stat,args.expectedSha256)}
  } catch { return null }
}

export function filePostcondition({handler:id,request:{args},nonce,precondition}) {
  checkPath(args.path,id==='file.recover' || id==='file.discard')
  if (id==='file.stage') {
    const {path,content,expectedSha256}=args, sha256=digest(Buffer.from(content))
    const stageId=nonce+expectedSha256+binding(path,expectedSha256,sha256,nonce)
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
    verifyRecoveryLink(recoveryProof(stage.folder,nonce),args.path,stage.original)
    return {recovered:true,sha256:stage.original,stageReviewRequired:true}
  }
  if (['file.apply','file.rollback'].includes(id) && stage.entries.includes(precondition?.held)) {
    const undo=id==='file.rollback', prior=undo?stage.candidate:stage.original
    const next=undo?stage.original:stage.candidate
    if (args.expectedSha256!==prior || (!undo && args.sha256!==next)) fail('OPERATION_UNKNOWN')
    snapshot(join(stage.folder,precondition.held),prior)
    snapshot(args.path,next)
    return {sha256:next,rolledBack:undo}
  }
  fail('OPERATION_UNKNOWN')
}

// The outcome is already durable. A changed target or stage requires manual review.
export function releaseRecoveryProof(intent) {
  if (intent?.handler!=='file.recover') return
  try {
    const {args}=intent.request
    checkPath(args.path,false)
    const stage=verifiedStage(args), proof=recoveryProof(stage.folder,intent.nonce)
    verifyRecoveryLink(proof,args.path,stage.original)
    fs.unlinkSync(proof)
  } catch { /* Leave unverified evidence in the retained stage. */ }
}

export const tools=[
  tool('system.info','System information','Inspect operating system, CPU and memory.',{},[],()=>({
    platform:os.platform(),release:os.release(),arch:os.arch(),cpus:os.availableParallelism(),
    totalBytes:os.totalmem(),freeBytes:os.freemem(),uptimeSeconds:os.uptime()
  })),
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
  tool('git.head','Git checkout identity','Read the current branch and commit ID from a local Git checkout.',{path},['path'],gitHead),
  tool('directory.list','List directory','List up to 100 immediate entries.',{path,limit},['path'],walk),
  tool('file.search','Search filenames','Find names containing query recursively, scanning up to 4096 entries.',
    {path,query:string(256),limit},['path','query'],walk),
  tool('file.stage','Stage file edit','Preview UTF-8 replacement up to 1 MiB. Retains original and candidate in a sibling directory.',
    {path,content:string(maxEdit,0),expectedSha256},['path','content','expectedSha256'],stage,false),
  tool('file.apply','Apply file edit','Verify hashes, move the original aside and exclusively link the new file. The path is briefly absent. Requires hardlinks.',
    {path,stageId,expectedSha256,sha256:expectedSha256},['path','stageId','expectedSha256','sha256'],commit,false),
  tool('file.rollback','Roll back file edit','Restore original bytes if the current file matches the applied SHA-256.',
    {path,stageId,expectedSha256},['path','stageId','expectedSha256'],args=>commit(args,true),false),
  tool('file.recover','Recover interrupted file edit','Restore the verified original only when the target is missing after an interrupted move. Retains the stage for manual review and cleanup.',
    {path,stageId},['path','stageId'],recover,false),
  tool('file.discard','Discard staged edit','Permanently delete this verified stage and its rollback copy, leaving the target unchanged.',
    {path,stageId},['path','stageId'],discard,false)
]
