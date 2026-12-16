import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { Incidents } from '../src/incidents.mjs'

const read = name => readFileSync(new URL('../src/ui/' + name, import.meta.url), 'utf8')

test('all console bindings and icons resolve locally under restrictive CSP', () => {
  const html = read('index.html')
  const js = read('console.js')
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1])
  assert.equal(ids.length, new Set(ids).size)
  for (const [, id] of js.matchAll(/\$\('([\w-]+)'\)/g)) assert.ok(ids.includes(id), id)
  for (const [, ref] of html.matchAll(/href="#([\w-]+)"/g)) assert.ok(ids.includes(ref), ref)
  assert.match(html, /<script src="\/console.js" defer><\/script>/)
  assert.doesNotMatch(html, /\s(?:on\w+|style)="|<style|https?:\/\//i)
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|localStorage|console\./)
  assert.match(read('style.css'), /forced-colors/)
})

function logic() {
  const source = read('console.js')
  const context = {}
  runInNewContext(source.split('\nstart()')[0], context)
  return context
}

test('search includes tool IDs and descriptions and matches activity details', () => {
  const { matches } = logic()
  assert.ok(matches(' FILE.re ', 'file.read', 'Read text'))
  assert.ok(matches('text', 'file.read', 'Read text'))
  assert.ok(matches('FILE.HASH', 'disable', 'file.hash'))
  assert.equal(matches('enable', 'disable', 'file.hash'), false)
})

test('real incident transitions only expose appropriate actions', () => {
  const { decisions } = logic()
  const store = new Incidents(':memory:', 'Atlas-7')
  try {
    assert.deepEqual([...decisions(store.current())], [])
    let state = store.observe({ service: true, internet: false, peer: true })
    assert.deepEqual([...decisions(state)], ['hold', 'help'])
    for (const [decision, expected] of [['hold',['release']], ['release',['hold','help']], ['help',['hold']]]) {
      const { incidentId, revision } = state
      state = store.decide({ incidentId, revision, decision })
      assert.deepEqual([...decisions(state)], expected)
    }
  } finally {
    store.close()
  }
})

test('fragment is cleared and credentials only travel in authorization headers', async () => {
  const context = logic()
  const calls = []
  Object.assign(context, {
    URLSearchParams,
    location: { hash: '#token=private-key', pathname: '/' },
    sessionStorage: new Map(),
    history: { replaceState: (...args) => calls.push(args[2]) },
    fetch: async (path, options) => {
      calls.push([path, options.method, options.headers.Authorization, options.body, options.redirect])
      return { ok: true, json: async () => ({}) }
    }
  })
  context.sessionStorage.setItem = context.sessionStorage.set
  context.sessionStorage.getItem = context.sessionStorage.get
  const request = context.connect()
  await request('/api/status', {})
  assert.deepEqual(calls, ['/', ['/api/status','POST','Bearer private-key','{}','error']])
})

test('web settings preview, cancel, save, stale reload and restore use saved placement', async () => {
  const html = read('index.html')
  let focused
  const node = () => ({
    attrs: new Map(), dataset: {}, children: [], value: '', textContent: '',
    setAttribute(key, value) { this.attrs.set(key, value) },
    removeAttribute(key) { this.attrs.delete(key) },
    focus() { focused = this },
    append(...items) { this.children.push(...items) },
    prepend(...items) { this.children.unshift(...items) },
    replaceChildren() { this.children = [] },
    get childElementCount() { return this.children.length },
    get valueAsNumber() { return Number(this.value) }
  })
  const nodes = new Map([...html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)].map(([tag, id]) =>
    [id, Object.assign(node(), { hidden: /\bhidden\b/.test(tag) })]))
  const get = id => nodes.get(id)
  const values = { version: 1, localName: '北の端末', peerName: 'Estación', peerId: '', serverTitle: '接続 MCP',
    localSide: 'right', searchLimit: 3, compact: false }
  Object.assign(values, { version: 2, endpoint: '', providerRefs: { tunnel: '', oauth: '' },
    recovery: { steps: ['inspect-status'] } })
  const notices = ['Restart the MCP connection to use the new defaults.']
  const documents = { 'MCP-Startup.json': '{}', 'MCP-Recovery.md': '# Recovery' }
  let settings = { revision: 3, values, previous: null, notices, documents }
  const distinct = { ...values, localName: 'Unsubmitted', localSide: 'left' }
  const heart = { evidence: { service: true, internet: false, peer: null }, observedAt: '2025-01-02T03:04:05Z',
    incidentId: 'case1', held: true, state: 'OPERATOR_HOLD', revision: 7,
    recoveryProcedure: { markdown: '# Pinned procedure', digest: 'c'.repeat(64) } }
  const response = (data, ok = true) => ({ ok, json: async () => structuredClone(data) })
  const saves = []
  const document = {
    getElementById: get, createElement: node, createElementNS: node,
    get activeElement() { return focused ?? node() }
  }
  const ctx = {
    document, location: { hash: '#token=private-key', pathname: '/' }, history: { replaceState() {} },
    sessionStorage: { setItem() {} }, URLSearchParams, setInterval() {},
    async fetch(path, {body}) {
      if (path === '/api/status') return response({
        machine: 'Node_71', activity: [{action:'Disabled',detail:'file.hash',at:heart.observedAt}],
        heart, tools: [], memory: {availableBytes:1,totalBytes:2}, updatedAt:heart.observedAt, uptimeSeconds:22, settings
      })
      if (path === '/api/config' && !body) return response(settings)
      const input = JSON.parse(body)
      if (input.revision !== settings.revision) return response({ error: 'STALE_REVISION' }, false)
      if (path === '/api/config/preview') return response({ ...settings, values: input.values })
      assert.ok(['/api/config', '/api/config/restore'].includes(path), path)
      saves.push(input)
      settings = { ...settings, revision: settings.revision + 1,
        values: input.values ?? settings.previous, previous: settings.values }
      return response(settings)
    }
  }
  runInNewContext(read('console.js'), ctx)
  await new Promise(setImmediate)
  assert.equal(document.title, '接続 MCP / Control Center / 北の端末')
  assert.equal(get('leftHealth').textContent, 'Estación')
  assert.equal(get('rightHealth').textContent, '北の端末')
  assert.equal(get('leftAge').textContent, 'No snapshot')
  assert.match(get('rightAge').textContent, /^Snapshot /)
  assert.match(get('warning').textContent, /北の端末/)
  assert.equal(get('hold').textContent, 'Release hold')
  get('expand').onclick()
  assert.equal(get('incidentProcedure').hidden, false)
  assert.equal(get('incidentProcedureText').textContent, heart.recoveryProcedure.markdown)
  assert.equal(get('incidentProcedureDigest').textContent, heart.recoveryProcedure.digest)
  get('incidentProcedure').open = true
  heart.incidentId = 'case2'
  delete heart.recoveryProcedure
  await get('refresh').onclick()
  assert.equal(get('incidentProcedure').open, false)
  assert.equal(get('incidentProcedure').hidden, true)
  assert.equal(get('incidentProcedureText').textContent, '')
  assert.equal(get('log').children[0].children[1].className, 'right')

  get('settingsNav').onclick()
  get('localName').value = distinct.localName
  get('localSide').value = distinct.localSide
  get('previewSettings').onclick()
  assert.equal(get('previewLeft').textContent, distinct.localName)
  assert.equal(get('leftName').textContent, 'Estación')
  get('cancelSettings').onclick()
  assert.equal(get('localName').value, values.localName)
  assert.equal(get('settingsPreview').hidden, true)
  assert.equal(saves.length, 0)

  const submit = () => get('preferences').onsubmit({preventDefault() {}})
  get('localName').value = 'Stale'
  settings = { ...settings, revision: 4, values: distinct }
  await submit()
  assert.equal(get('localName').value, 'Stale')
  assert.equal(get('saveSettings').disabled, true)
  assert.equal(focused, get('settingsMessage'))
  assert.match(get('settingsMessage').textContent, /changed elsewhere/)
  get('cancelSettings').onclick()
  assert.equal(get('localName').value, distinct.localName)
  get('localName').value = 'Café du Nord'
  await submit()
  assert.equal(get('configReview').hidden, false)
  assert.equal(saves.length, 0)
  await get('applyConfig').onclick()
  assert.equal(get('leftName').textContent, 'Café du Nord')
  assert.match(get('settingsMessage').textContent, /Restart the MCP connection/)
  await get('restoreSettings').onclick()
  assert.match(get('reviewChanges').textContent, new RegExp(distinct.localName))
  assert.equal(get('configReview').hidden, false)
  assert.equal(get('leftName').textContent, 'Café du Nord')
  await get('applyConfig').onclick()
  assert.equal(get('leftName').textContent, distinct.localName)
})
