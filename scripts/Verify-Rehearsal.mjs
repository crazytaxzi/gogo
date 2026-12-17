import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join, win32 } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

// Run independently on each approved Windows PC using a trusted Node runtime:
// node.exe Verify-Rehearsal.mjs --main C:\twin\src\main.mjs --scratch C:\qa --machine pc-a
// Scratch must be a pre-existing short directory on a local NTFS volume.
const maxReplyBytes = 64 * 1024
const original = 'mode=original\r\nfixture=local\r\n'
const candidate = 'mode=reviewed\r\nfixture=local\r\n'
const intervening = 'mode=intervening\r\nfixture=local\r\n'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const verifyDisk = async (file, expected) => assert.equal(hash(await readFile(file)), hash(expected))
const machineId = /^(?!(?:host|remote)$)[a-z0-9][a-z0-9_-]{0,63}$/i

function options() {
  const { values, tokens } = parseArgs({
    options: { main: { type: 'string' }, scratch: { type: 'string' }, machine: { type: 'string' },
      'target-scratch': { type: 'string' }, compact: { type: 'boolean' } },
    tokens: true
  })
  assert.equal(process.platform, 'win32', 'This rehearsal requires Windows')
  assert.equal(tokens.length, Object.keys(values).length, 'Supply each option only once')
  const target = values['target-scratch']
  assert.ok(machineId.test(values.machine ?? ''), 'Supply a physical machine ID')
  assert.equal(basename(values.main ?? ''), 'main.mjs', 'Supply the trusted package entry point')
  for (const p of [values.main, values.scratch, target ?? values.scratch]) {
    assert.ok(/^[a-z]:\\/i.test(p ?? '') && win32.normalize(p) === p && !p.slice(2).includes(':'),
      'Use normalized local Windows drive paths')
  }
  assert.ok(values.scratch.length <= 45, 'Choose a short scratch path')
  if (target) assert.ok(target.length <= 45, 'Choose a short target scratch path')
  return { ...values, target }
}

async function within(promise, ms, reason) {
  const timeout = new AbortController()
  try {
    return await Promise.race([
      promise,
      delay(ms, null, { signal: timeout.signal }).then(() => { throw Error(reason) })
    ])
  } finally {
    timeout.abort()
  }
}

function connect(main, machine, base, state, compact) {
  const env = { ...process.env, TMP: base, TEMP: base }
  delete env.NODE_OPTIONS
  delete env.NODE_PATH
  delete env.TWIN_SESSION_CHANNEL
  const child = spawn(process.execPath, [main, '--machine', machine, '--state', state, ...(compact ? ['--compact'] : [])], {
    cwd: base, stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true
  })
  const exited = once(child, 'exit')
  exited.catch(() => {})
  child.stdin.on('error', () => {})
  child.on('error', () => {})
  child.stderr.resume()
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const replies = output[Symbol.asyncIterator]()
  let id = 0
  let operation = 0
  async function call(method, params, notification = false) {
    const frame = { jsonrpc: '2.0', method, params, ...(notification ? {} : { id: ++id }) }
    child.stdin.write(JSON.stringify(frame) + '\n')
    if (notification) return
    const answer = await within(replies.next(), 10000, 'Stdio reply timed out for ' + method)
    assert.equal(answer.done, false, 'Stdio ended before reply')
    assert.ok(Buffer.byteLength(answer.value) <= maxReplyBytes, 'Synthetic fixture reply exceeded budget')
    const reply = JSON.parse(answer.value)
    assert.equal(reply.jsonrpc, '2.0')
    assert.equal(reply.id, id)
    return reply
  }

  async function tool(name, fields) {
    const method = compact ? 'capabilities.define' : 'capabilities.' + name
    const reply = await call('tools/call', { name: method, arguments: compact ? { ...fields, mode: name } : fields })
    if (reply.error) return { rpcError: reply.error.code }
    const { structuredContent, content, isError } = reply.result
    assert.equal(content.length, 1)
    assert.equal(content[0].type, 'text')
    assert.deepEqual(JSON.parse(content[0].text), structuredContent)
    return isError ? { refusal: structuredContent.code } : structuredContent
  }

  return {
    stopped: () => !child.pid || child.exitCode !== null || child.signalCode !== null,
    async ready() {
      const hello = await call('initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'C05 rehearsal', version: '1' }
      })
      assert.equal(hello.result.serverInfo.name, 'Twin ' + machine)
      await call('notifications/initialized', {}, true)
      const list = await call('tools/list', {})
      assert.equal(list.result.tools.length, compact ? 2 : 4)
      assert.ok(list.result.tools.some(tool => tool.name === (compact ? 'capabilities.define' : 'capabilities.run')))
    },
    run: (ref, args, target = machine) => tool('run', { ref: 'host.' + ref, args, target, operationId: 'c05-' + ++operation }),
    read: (ref, args) => tool('read', { ref: 'host.' + ref, args }),
    async close() {
      try {
        child.stdin.end()
        const [code, signal] = await within(exited, 5000, 'Stdio child did not exit cleanly')
        assert.equal(signal, null)
        assert.equal(code, 0)
      } catch (err) {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          child.kill()
          await within(exited, 5000, 'Could not stop the isolated stdio child')
        }
        throw err
      } finally {
        output.close()
      }
    }
  }
}

async function missing(file) {
  await assert.rejects(lstat(file), { code: 'ENOENT' })
}

function assertGuard(reply, definitive) {
  assert.deepEqual(reply, { refusal: definitive })
  return reply.refusal
}

async function rehearse(app, machine, folder, evidence) {
  const path = join(folder, 'fixture.txt')
  const alias = join(folder, 'other.txt')
  await writeFile(path, original, { flag: 'wx' })
  await writeFile(alias, original, { flag: 'wx' })
  const originalHash = hash(original)
  const candidateHash = hash(candidate)
  const stage = () => app.run('file.stage', { path, content: candidate, expectedSha256: originalHash })
  const sha256 = async file => (await app.read('file.hash', { path: file })).sha256
  const stageFolder = id => {
    assert.match(id, /^[a-f0-9]{160}$/)
    return join(folder, '.twin-' + id.slice(0, 32))
  }

  assert.equal(await sha256(path), originalHash)
  const reviewed = await stage()
  assert.equal(reviewed.expectedSha256, originalHash)
  assert.equal(reviewed.sha256, candidateHash)
  assert.equal(reviewed.diff.firstLine, 1)
  assert.match(reviewed.diff.removed.preview, /mode=original/)
  assert.match(reviewed.diff.added.preview, /mode=reviewed/)
  await verifyDisk(path, original)
  const previewDir = stageFolder(reviewed.stageId)
  await verifyDisk(join(previewDir, 'original'), original)
  await verifyDisk(join(previewDir, 'candidate'), candidate)
  evidence.push({ operation: 'stage', originalHash, candidateHash, diff: reviewed.diff })

  const apply = { path, stageId: reviewed.stageId, expectedSha256: originalHash, sha256: candidateHash }
  const otherMachine = machine.toLowerCase() === 'c05-wrong-a' ? 'C05-Wrong-B' : 'C05-Wrong-A'
  const wrongMachine = await app.run('file.apply', apply, otherMachine)
  assert.ok(wrongMachine.rpcError === -32602 || wrongMachine.refusal === 'TARGET_MISMATCH')
  assert.deepEqual(await app.run('file.apply', { ...apply, path: alias }), { refusal: 'HASH_MISMATCH' })
  await verifyDisk(alias, original)
  await verifyDisk(path, original)
  await writeFile(path, intervening)
  assert.deepEqual(await app.run('file.apply', apply), { refusal: 'HASH_MISMATCH' })
  await verifyDisk(path, intervening)
  evidence.push({ operation: 'reject wrong target and stale file', wrongMachine,
    wrongPath: 'HASH_MISMATCH', changedBytes: 'HASH_MISMATCH' })
  await writeFile(path, original)

  assert.deepEqual(await app.run('file.apply', apply), { sha256: candidateHash, rolledBack: false })
  assert.equal(await sha256(path), candidateHash)
  await verifyDisk(path, candidate)
  assert.deepEqual(await app.run('file.rollback', { path, stageId: reviewed.stageId, expectedSha256: candidateHash }),
    { sha256: originalHash, rolledBack: true })
  await verifyDisk(path, original)
  assert.deepEqual(await app.run('file.discard', { path, stageId: reviewed.stageId }), { discarded: true })
  await missing(previewDir)
  await verifyDisk(path, original)
  evidence.push({ operation: 'apply, rollback and discard', appliedHash: candidateHash, restoredHash: originalHash })

  const interrupted = await stage()
  const interruptedDir = stageFolder(interrupted.stageId)
  const recover = { path, stageId: interrupted.stageId }
  const existingTargetRefusal = assertGuard(await app.run('file.recover', recover), 'EEXIST')
  await verifyDisk(path, original)
  // Reproduce the observable move-before-link state on this fixture only.
  // This deliberate rename is not a worker crash, service stop or power-loss test.
  const held = join(interruptedDir, 'held-' + randomBytes(16).toString('hex'))
  await rename(path, held)
  await missing(path)
  await verifyDisk(held, original)
  assert.deepEqual(await app.run('file.recover', recover),
    { recovered: true, sha256: originalHash, stageReviewRequired: true })
  await verifyDisk(path, original)
  assert.equal(await sha256(path), originalHash)
  await verifyDisk(held, original)
  const pendingDiscardRefusal = assertGuard(await app.run('file.discard', recover), 'UNSAFE_STAGE')
  await verifyDisk(path, original)
  await verifyDisk(held, original)
  await verifyDisk(alias, original)
  evidence.push({ operation: 'recover from simulated move-before-link', unrelatedFileIntact: true,
    restoredHash: originalHash, heldBytesRetained: true, existingTargetRefusal, pendingDiscardRefusal })
}

async function main() {
  const config = options()
  const scratch = await realpath(config.scratch)
  assert.equal(scratch.toLowerCase(), config.scratch.toLowerCase(), 'Scratch must resolve to its given path')
  const target = config.target && await realpath(config.target)
  if (target) {
    assert.equal(target.toLowerCase(), config.target.toLowerCase(), 'Target must resolve to its given path')
    assert.notEqual((await lstat(target, { bigint: true })).dev, (await lstat(scratch, { bigint: true })).dev,
      'Choose scratch directories on distinct volumes')
  }
  const mainHash = hash(await readFile(config.main))
  const base = await mkdtemp(join(scratch, 'c05-'))
  const state = join(base, 'state')
  let targetBase
  const evidence = []
  let app
  let failed
  try {
    await mkdir(state, { mode: 0o700 })
    if (target) targetBase = await mkdtemp(join(target, 'c05-target-'))
    const folder = join(targetBase ?? base, 'files')
    await mkdir(folder, { mode: 0o700 })
    if (target) {
      assert.notEqual((await lstat(state, { bigint: true })).dev, (await lstat(folder, { bigint: true })).dev)
      evidence.push({ operation: 'distinct volumes', stateRoot: win32.parse(state).root,
        targetRoot: win32.parse(folder).root })
    }
    app = connect(config.main, config.machine, base, state, config.compact)
    await app.ready()
    await rehearse(app, config.machine, folder, evidence)
  } catch (err) {
    failed = err
  } finally {
    try {
      await app?.close()
    } catch (err) {
      failed ??= err
    }
    for (const dir of [targetBase, base].filter(Boolean)) {
      try {
        assert.ok(!app || app.stopped(), 'Child is still active')
        await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
        await missing(dir)
      } catch (err) {
        failed ??= err
        console.error('Cleanup unconfirmed for disposable directory ' + dir)
      }
    }
  }
  console.log(JSON.stringify({ machine: config.machine, node: process.version, mainHash, syntheticOnly: true,
    profile: config.compact ? 'compact' : 'standard', crossVolume: Boolean(target),
    simulatedInterruption: true, evidence, result: failed ? 'FAIL' : 'PASS' }, null, 2))
  if (failed) throw failed
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
