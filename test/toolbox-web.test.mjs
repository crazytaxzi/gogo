import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { startConsole } from '../src/console.mjs'
import { createApp } from '../src/app.mjs'

const machine = 'Toolbox-Web'
const prefix = '/api/toolbox/'
const fixtureRoot = fileURLToPath(new URL('../refuse/toolbox-web/', import.meta.url))

async function fixture(t) {
  await mkdir(fixtureRoot, { recursive: true })
  const root = await mkdtemp(join(fixtureRoot, 'case-'))
  const stateDir = join(root, 'state')
  let console, app
  t.after(async () => {
    try {
      await console?.close()
      app?.close()
    } finally { await rm(root, { recursive: true, force: true }) }
  })
  console = await startConsole({ machine, stateDir })
  app = createApp({ machine, stateDir })
  const { origin, hash } = new URL(console.url)
  const authorization = 'Bearer ' + hash.slice(7)
  async function send(route, input, overrides) {
    const post = input !== undefined
    const headers = { Authorization: authorization, ...(post && { 'Content-Type': 'application/json', Origin: origin }), ...overrides }
    const response = await fetch(origin + prefix + route, {
      method: post ? 'POST' : 'GET', headers, body: post ? JSON.stringify(input) : undefined
    })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('access-control-allow-origin'), null)
    return { status: response.status, body: await response.json() }
  }
  async function request(route, input) {
    const { status, body } = await send(route, input)
    assert.equal(status, 200, JSON.stringify(body))
    return body
  }
  async function error(route, input, status, code, headers) {
    assert.deepEqual(await send(route, input, headers), { status, body: { error: code } })
  }
  return { root, stateDir, app, request, error, url: new URL(console.url) }
}

test('authenticated toolbox routes inspect, diff and test real saved revisions with durable management receipts', async t => {
  const { root, stateDir, app, request, error } = await fixture(t)
  const handlers = await request('handlers')
  assert.ok(handlers.some(item => item.id === 'file.read' && item.readOnly))
  assert.ok(handlers.some(item => item.id === 'file.stage' && !item.readOnly))
  assert.ok(handlers.every(item => !item.id.startsWith('catalog.')))
  await error('handlers', undefined, 401, 'UNAUTHORIZED', { Authorization: 'Bearer wrong' })
  await error('inspect', { id: 'file.read' }, 403, 'FORBIDDEN', { Origin: 'https://elsewhere.invalid' })
  await error('inspect', { id: 'catalog.delete' }, 403, 'PROTECTED_TOOL')
  await error('action', { action: 'file.stage', operationId: 'blocked', args: {} }, 400, 'INVALID_INPUT')

  const id = 'custom.webread'
  const definition = { id, title: 'Inspect a fixture', description: 'Read fixture text.', handler: 'file.read', tags: ['read'] }
  const draft = await request('diff', { id, definition })
  assert.ok(draft.changes.some(change => change.field === 'handler' && change.after === 'file.read'))
  await error('inspect', { id }, 409, 'TOOL_NOT_FOUND')
  const create = { action: 'create', operationId: 'web-create', args: definition }
  await error('action', { ...create, target: 'Other-Node' }, 400, 'INVALID_INPUT')
  const created = await request('action', create)
  assert.equal(created.receipt.target, machine)
  assert.equal(created.receipt.state, 'COMPLETED')
  const durable = await app.dispatch('capabilities.read', { ref: 'host.operation.status', args: { operationId: create.operationId } })
  assert.deepEqual(created.receipt, durable)
  const first = (await request('inspect', { id })).current
  assert.equal(first.revision, created.result.revision)
  assert.equal(first.inputSchema.properties.path.type, 'string')

  const path = join(root, 'fixture.txt')
  await writeFile(path, 'Hello from the installed read handler.')
  const tested = await request('test', { id, expectedRevision: first.revision, args: { path, length: 5 } })
  assert.equal(tested.result.data, 'Hello')
  assert.deepEqual(tested.result, await app.dispatch('capabilities.read', {
    ref: 'host.' + id, args: { path, length: 5 }
  }))
  await error('test', { id, expectedRevision: first.revision, args: { path: join(stateDir, 'catalog.sqlite') } },
    403, 'PROTECTED_STATE')
  const writeTool = (await request('inspect', { id: 'file.stage' })).current
  await error('test', { id: 'file.stage', expectedRevision: writeTool.revision }, 409, 'READ_ONLY_REQUIRED')

  const edited = { ...definition, title: 'Updated title', expectedRevision: first.revision }
  const { result: second } = await request('action', { action: 'edit', operationId: 'web-edit', args: edited })
  await error('action', { action: 'edit', operationId: 'web-stale', args: edited }, 409, 'STALE_REVISION')
  await error('test', { id, expectedRevision: first.revision, args: { path } }, 409, 'STALE_REVISION')
  const historical = await request('inspect', { id, revision: first.revision })
  assert.equal(historical.current.revision, second.revision)
  assert.equal(historical.selected.title, definition.title)
  const diff = await request('diff', { id, beforeRevision: first.revision, afterRevision: second.revision })
  assert.deepEqual(diff.changes, [{ field: 'title', before: definition.title, after: edited.title }])

  const apply = (action, expectedRevision) => request('action', { action, operationId: 'web-' + action, args: { id, expectedRevision } })
  const { result: disabled } = await apply('disable', second.revision)
  assert.equal(disabled.enabled, false)
  await error('test', { id, expectedRevision: disabled.revision, args: { path } }, 409, 'TOOL_DISABLED')
  assert.match((await request('export')).manifest, /^# .*"id":"custom\.webread"/m)
  const { result: enabled } = await apply('enable', disabled.revision)
  assert.equal(enabled.enabled, true)
  const { result: removed } = await apply('delete', enabled.revision)
  assert.equal(removed.deleted, true)
  assert.deepEqual(await request('action', create), created)
  assert.equal((await request('inspect', { id })).current.deleted, true)
})

test('manifest preview and atomic application reject malformed and stale input and replay the original receipt', async t => {
  const { app, request, error } = await fixture(t)
  const original = await request('export')
  assert.doesNotMatch(original.manifest, /"id":"(catalog\.|mcp\.|operation\.|incident\.)/)
  const ids = new Set(['file.read', 'system.info'])
  const changed = original.manifest.split('\n').map(line =>
    ids.has(JSON.parse(line).id) ? '# ' + line : line).join('\n')
  const malformed = changed.replace('"description":', '"altered":')
  await error('preview-import', { manifest: malformed }, 400, 'INVALID_MANIFEST')
  await error('import', { operationId: 'bad-import', args: { manifest: malformed, expectedRevision: original.revision } },
    400, 'INVALID_MANIFEST')
  assert.deepEqual(await request('export'), original)
  const preview = await request('preview-import', { manifest: changed })
  assert.deepEqual(new Set(preview.changes.map(change => change.id)), ids)
  assert.ok(preview.changes.every(change => change.before && !change.after))
  assert.deepEqual(await request('export'), original)
  const input = { operationId: 'bulk-disable', args: { manifest: changed, expectedRevision: preview.revision } }
  const applied = await request('import', input)
  assert.equal(applied.result.changed, 2)
  assert.equal(applied.receipt.target, machine)
  assert.equal(applied.receipt.tool, 'catalog.edit')
  assert.deepEqual(applied.receipt, await app.dispatch('capabilities.read', {
    ref: 'host.operation.status', args: { operationId: input.operationId }
  }))
  const imported = await request('export')
  assert.deepEqual(new Set(imported.manifest.split('\n').filter(line => line.startsWith('# '))
    .map(line => JSON.parse(line.slice(2)).id)), ids)
  assert.notEqual(imported.revision, original.revision)
  await error('import', { ...input, operationId: 'stale-import' }, 409, 'STALE_REVISION')
  assert.deepEqual(await request('import', input), applied)
  await error('import', { ...input, args: { ...input.args, manifest: original.manifest } }, 409, 'OPERATION_CONFLICT')
})

test('a toolbox manifest above 1 MiB survives JSON transport and applies under the catalog limit', async t => {
  const { app, request, error } = await fixture(t)
  const description = '"\\'.repeat(3800)
  for (let index = 0; index < 80; index++) {
    const id = 'custom.manifest' + index
    await app.dispatch('capabilities.run', { ref: 'host.catalog.create', target: machine, operationId: id.replace('.', '-'),
      args: { id, title: id, description, handler: 'system.info' } })
  }
  const { manifest } = await request('export')
  assert.ok(Buffer.byteLength(manifest) > 1024 * 1024)
  assert.ok(Buffer.byteLength(manifest) <= 2 * 1024 * 1024)
  const changed = '# ' + manifest
  assert.ok(Buffer.byteLength(JSON.stringify({ manifest: changed })) > 2 * 1024 * 1024)
  const { revision, changes } = await request('preview-import', { manifest: changed })
  assert.equal(changes.length, 1)
  const { result } = await request('import', { operationId: 'large-import',
    args: { manifest: changed, expectedRevision: revision } })
  assert.equal(result.changed, 1)
  assert.equal((await request('inspect', { id: changes[0].id })).current.enabled, false)
  const tooLarge = 'é'.repeat(1024 * 1024 + 1)
  await error('preview-import', { manifest: tooLarge }, 413, 'MANIFEST_TOO_LARGE')
})

test('packaged toolbox controls review edits, read actual files and keep stale drafts visible', async t => {
  const { app, root, url } = await fixture(t)
  const html = await (await fetch(url.origin)).text()
  const script = await (await fetch(url.origin + '/console.js')).text()
  let focused, downloaded, blob
  const node = () => ({
    dataset: {}, children: [], value: '', textContent: '', files: [],
    setAttribute() {}, removeAttribute() {},
    focus() { focused = this },
    append(...items) { this.children.push(...items) },
    prepend(...items) { this.children.unshift(...items) },
    replaceChildren() { this.children.length = 0 },
    querySelectorAll() { return this.children.flatMap(item => item.children.filter(child => child.dataset.tool)) },
    get childElementCount() { return this.children.length },
    click() { downloaded = this.download }
  })
  const nodes = new Map([...html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)].map(([tag, id]) =>
    [id, Object.assign(node(), { hidden: /\bhidden\b/.test(tag) })]))
  const get = id => nodes.get(id)
  const classes = new Set()
  const document = { getElementById: get, createElement: node, createElementNS: node,
    body: { classList: { toggle(name, enabled) {
      if (enabled) classes.add(name)
      else classes.delete(name)
    } } },
    get activeElement() { return focused ?? node() } }
  runInNewContext(script, {
    document, location: url, history: { replaceState() {} }, sessionStorage: { setItem() {} },
    crypto, Blob, TextDecoder, URLSearchParams, setInterval() {}, setTimeout(callback) { callback() },
    URL: { createObjectURL(value) { blob = value; return 'blob:fixture' }, revokeObjectURL() {} },
    fetch(path, options) {
      return fetch(url.origin + path, {
        ...options, headers: { ...options.headers, ...(options.method === 'POST' && { Origin: url.origin }) }
      })
    }
  })
  for (let attempt = 0; get('content').hidden && attempt < 100; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const submit = id => get(id).onsubmit({ preventDefault() {} })
  const set = (id, value) => { get(id).value = value }
  const click = id => get(id).onclick()
  assert.equal(get('content').hidden, false)
  set('density', 'compact')
  get('density').onchange()
  assert.ok(classes.has('compact'))
  click('toolsNav')
  await click('newTool')
  assert.equal(focused, get('toolHeading'))
  const id = 'custom.packaged'
  set('toolId', id)
  set('toolTitle', 'Packaged web test')
  set('toolDescription', 'Read the actual disposable fixture')
  set('toolHandler', 'file.read')
  set('toolTags', JSON.stringify(['web\nfixture']))
  await submit('toolDefinition')
  assert.equal(focused, get('toolReviewHeading'))
  assert.match(get('toolChanges').textContent, /file\.read/)
  await click('applyTool')
  assert.match(get('toolMessage').textContent, /Saved on Toolbox-Web · Receipt/)
  const { current } = app.toolbox.inspect({ id })
  const path = join(root, 'web-fixture.txt')
  await writeFile(path, 'Packaged console fixture')
  set('toolArgs', JSON.stringify({ path, length: 8 }))
  await submit('toolTest')
  assert.equal(JSON.parse(get('toolTestResult').textContent).data, 'Packaged')
  assert.deepEqual(current.tags, ['web\nfixture'])

  set('toolTitle', 'Draft from web')
  await submit('toolDefinition')
  await app.dispatch('capabilities.run', { ref: 'host.catalog.edit', target: machine, operationId: 'other-editor',
    args: { id, expectedRevision: current.revision, handler: current.handler, title: 'Concurrent change',
      description: current.description, tags: current.tags } })
  await click('applyTool')
  assert.equal(get('toolTitle').value, 'Draft from web')
  assert.equal(get('reviewTool').disabled, true)
  assert.match(get('toolMessage').textContent, /saved definition changed/)
  await click('reloadTool')
  assert.equal(get('toolTitle').value, 'Concurrent change')
  set('toolVersion', current.revision)
  await get('toolVersion').onchange()
  await click('compareVersion')
  assert.match(get('toolComparison').textContent, /Packaged web test/)
  set('toolVersion', app.toolbox.inspect({ id }).current.revision)
  await get('toolVersion').onchange()
  click('disableTool')
  await click('applyTool')
  assert.equal(get('toolTest').hidden, true)
  assert.equal(get('enableTool').hidden, false)
  click('enableTool')
  await click('applyTool')
  assert.equal(get('toolTest').hidden, false)
  click('disableTool')
  await click('applyTool')
  await click('exportToolbox')
  assert.equal(downloaded, 'MCP-Toolbox.txt')
  const manifest = await blob.text()
  assert.match(manifest, /^# .*"id":"custom\.packaged"/m)
  const restored = new Blob([manifest.replace(/^# /m, '')])
  get('importToolbox').files = [restored]
  await get('importToolbox').onchange()
  assert.match(get('toolChanges').textContent, /Disabled → Enabled/)
  await click('applyTool')
  assert.equal(app.toolbox.inspect({ id }).current.enabled, true)
  await click('reloadTool')
  click('deleteTool')
  await click('applyTool')
  assert.equal(app.toolbox.inspect({ id }).current.deleted, true)
})
