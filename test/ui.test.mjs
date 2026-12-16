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
  const store = new Incidents(':memory:', 'GamePC')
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
