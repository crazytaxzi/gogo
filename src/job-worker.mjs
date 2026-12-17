import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, normalize, parse, relative, sep } from 'node:path'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'

const chunkSize = 1024 * 1024
export const maxHashBytes = 16 * 1024 ** 3
export const workerCounters = { stop:0, processed:1, size:2 }
const windows = process.platform==='win32'

function check(ok,code) {
  if (!ok) throw Object.assign(new Error(code),{code})
}

export function validJobPath(path) {
  return typeof path==='string' && path.length<=4096 && path.isWellFormed() &&
    isAbsolute(path) && !path.includes('\0') && normalize(path)===path &&
    !/^[/\\]{2}/.test(path) && (!windows || (/^[a-z]:\\/i.test(path) && !path.slice(2).includes(':')))
}

function identity(stat,other) {
  return stat?.dev===other.dev && stat.ino===other.ino
}

function guardPath(path,protectedFiles,stat) {
  const {root}=parse(path)
  let current=root
  for (const part of path.slice(root.length).split(sep).filter(Boolean)) {
    check(!(windows?part.toLowerCase():part).startsWith('.twin-'),'UNSAFE_PATH')
    current+=(current.endsWith(sep)?'':sep)+part
    check(!lstatSync(current).isSymbolicLink(),'UNSAFE_PATH')
  }
  check(relative(realpathSync.native(path),path)==='','UNSAFE_PATH')
  for (const file of protectedFiles) {
    check(relative(file,path)!=='' &&
      !identity(lstatSync(file,{bigint:true,throwIfNoEntry:false}),stat),'PROTECTED_STATE')
  }
}

function hashFile({path,maxBytes,protectedFiles,counters}) {
  const progress=new BigInt64Array(counters)
  const stopped=()=>check(!Atomics.load(progress,workerCounters.stop),'JOB_CANCELLED')
  stopped()
  check(validJobPath(path),'INVALID_INPUT')
  const before=lstatSync(path,{bigint:true})
  check(before.isFile(),'NOT_FILE')
  guardPath(path,protectedFiles,before)
  const fd=openSync(path,constants.O_RDONLY | (constants.O_NOFOLLOW??0) | (constants.O_NONBLOCK??0))
  try {
    const initial=fstatSync(fd,{bigint:true})
    check(initial.isFile() && identity(before,initial),'FILE_CHANGED')
    guardPath(path,protectedFiles,initial)
    check(initial.size<=BigInt(maxBytes),'JOB_INPUT_TOO_LARGE')
    Atomics.store(progress,workerCounters.size,initial.size)
    const size=Number(initial.size)
    const hash=createHash('sha256')
    const buffer=Buffer.allocUnsafe(Math.min(chunkSize,size))
    for (let position=0; position<size;) {
      stopped()
      const count=readSync(fd,buffer,0,Math.min(buffer.length,size-position),position)
      check(count>0,'FILE_CHANGED')
      hash.update(buffer.subarray(0,count))
      position+=count
      Atomics.store(progress,workerCounters.processed,BigInt(position))
    }
    stopped()
    const end=fstatSync(fd,{bigint:true})
    check(end.size===initial.size && end.mtimeNs===initial.mtimeNs && end.ctimeNs===initial.ctimeNs &&
      identity(lstatSync(path,{bigint:true}),initial),'FILE_CHANGED')
    guardPath(path,protectedFiles,end)
    return {size,sha256:hash.digest('hex')}
  } finally { closeSync(fd) }
}

if (!isMainThread) {
  try { parentPort.postMessage({result:hashFile(workerData)}) }
  catch (error) {
    const code=/^[A-Z][A-Z_0-9]*$/.test(error?.code)?error.code:'IO_ERROR'
    parentPort.postMessage({error:code})
  }
}
