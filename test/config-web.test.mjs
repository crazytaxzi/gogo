import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { startConsole } from '../src/console.mjs'

test('configuration controls review and activate real local console settings', async t => {
  const root = await mkdtemp(join(tmpdir(),'twin-web-config-'))
  const stateDir = join(root,'state')
  let server
  t.after(async () => {
    try { await server?.close() } finally { await rm(root, { recursive: true, force: true }) }
  })
  server = await startConsole({ machine: 'Config-Web', stateDir })
  const { origin, hash, pathname } = new URL(server.url)
  const html = await (await fetch(origin)).text()
  let focused, download, exported
  const node = () => ({
    dataset: {}, children: [], value: '', textContent: '', checked: false, files: [],
    setAttribute() {}, removeAttribute() {},
    focus() { focused = this },
    append(...items) { this.children.push(...items) },
    prepend(...items) { this.children.unshift(...items) },
    replaceChildren() { this.children.length = 0 },
    get childElementCount() { return this.children.length },
    get valueAsNumber() { return Number(this.value) },
    click() { download = this.download }
  })
  const nodes = new Map([...html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)].map(([tag, id]) =>
    [id, Object.assign(node(), { hidden: /\bhidden\b/.test(tag) })]))
  const get = id => nodes.get(id)
  const network = []
  const saved = async () => {
    const response = await fetch(origin + '/api/config', { headers: { Authorization: 'Bearer ' + hash.slice(7) } })
    assert.equal(response.status, 200)
    return response.json()
  }

  runInNewContext(await (await fetch(origin + '/console.js')).text(), {
    document: { getElementById: get, createElement: node, createElementNS: node,
      get activeElement() { return focused ?? node() } },
    location: { hash, pathname }, history: { replaceState() {} },
    URLSearchParams, sessionStorage: { setItem() {} }, setInterval() {},
    Blob, URL: { createObjectURL(blob) { exported = blob; return 'blob:export' }, revokeObjectURL() {} },
    setTimeout(callback) { callback() },
    async fetch(path, options) {
      network.push({ path, body: options.body })
      return fetch(origin + path, {
        ...options, headers: { ...options.headers, ...(options.method === 'GET' ? {} : { Origin: origin }) }
      })
    }
  })
  // Wait for the automatic status fetch and configuration initialization.
  for (let attempt = 0; get('preferences').hidden && attempt < 100; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  get('settingsNav').onclick()
  const original = await saved()
  assert.equal(get('preferences').hidden, false)

  const submit = () => get('preferences').onsubmit({ preventDefault() {} })
  get('localName').value = 'Configured Twin'
  get('endpoint').value = 'https://example.invalid/mcp'
  get('tunnelReference').value = 'provider.named-tunnel'
  get('searchLimit').value = '9'
  const steps = [...original.values.recovery.steps].reverse()
  get('recoverySteps').value = steps.join('\n')
  await submit()
  assert.equal(focused, get('configReviewHeading'))
  assert.match(get('reviewChanges').textContent, /Configured Twin/)
  assert.match(get('reviewRecoveryDocument').textContent, /MCP Recovery/)
  assert.equal(get('applyConfig').disabled, true)
  assert.equal((await saved()).revision, original.revision)

  get('reviewRecovery').checked = true
  get('reviewRecovery').onchange()
  await get('applyConfig').onclick()
  const changed = await saved()
  assert.equal(changed.values.localName, 'Configured Twin')
  assert.deepEqual(changed.values.recovery.steps, steps)
  assert.match(get('startupDocument').textContent, /provider\.named-tunnel/)
  assert.match(get('settingsMessage').textContent, /Configuration saved/)

  await get('exportConfig').onclick()
  assert.equal(download, 'MCP-Settings.json')
  const portable = JSON.parse(await exported.text())
  assert.deepEqual(Object.keys(portable).sort(), ['profile', 'recovery', 'version'])
  assert.doesNotMatch(await exported.text(), /provider\.named-tunnel|example\.invalid|Configured Twin/)

  const importFile = async value => {
    const contents = JSON.stringify(value)
    get('importConfig').files = [{ size: contents.length, async text() { return contents } }]
    await get('importConfig').onchange()
  }
  const requestsBefore = network.length
  await importFile({ ...portable, providerRefs: { tunnel: 'disallowed-import-field' } })
  assert.equal(network.length, requestsBefore)
  assert.match(get('settingsMessage').textContent, /valid version 2 portable settings JSON file/)
  await importFile({ ...portable, profile: { ...portable.profile, searchLimit: 11 } })
  assert.match(get('reviewChanges').textContent, /Proposed\n11/)
  assert.equal((await saved()).values.searchLimit, 9)
  await get('applyConfig').onclick()
  const imported = await saved()
  assert.equal(imported.values.searchLimit, 11)
  assert.equal(imported.values.providerRefs.tunnel, 'provider.named-tunnel')
  assert.equal(imported.values.endpoint, 'https://example.invalid/mcp')

  await get('restoreSettings').onclick()
  assert.match(get('reviewChanges').textContent, /Proposed\n9/)
  await get('applyConfig').onclick()
  const restored = await saved()
  assert.equal(restored.values.searchLimit, 9)
  assert.deepEqual(restored.values.recovery.steps, steps)
})
