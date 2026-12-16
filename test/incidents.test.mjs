import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Incidents } from '../src/incidents.mjs'

function fixture(t, machine = 'GamePC') {
  const folder = mkdtempSync(join(tmpdir(), 'twin-inc-'))
  const file = join(folder, 'journal.sqlite')
  const stores = []
  t.after(() => {
    for (const db of stores) db.close()
    rmSync(folder, { recursive: true, force: true })
  })
  return (name = machine) => {
    const db = new Incidents(file, name)
    stores.push(db)
    return db
  }
}
const healthy = { service: true, internet: true, peer: true }
const wan = { ...healthy, internet: false }
const offline = { ...wan, peer: false }
const reply = ({ incidentId, revision }, decision) => ({ incidentId, revision, decision })
const questions = db => db.pending().filter(event => event.type === 'mcp.internet_lost')

test('unknown evidence cannot activate ALERT or establish health', t => {
  const db = fixture(t)()
  assert.equal(db.current().state, 'SUSPECT')
  assert.equal(db.observe(healthy, 1).state, 'HEALTHY')
  assert.equal(db.observe({ ...healthy, peer: null }, 2).state, 'SUSPECT')
  assert.equal(db.observe({ ...wan, peer: null }, 3).state, 'SUSPECT')
  assert.deepEqual(questions(db), [])
  assert.equal(db.observe(offline, 4).state, 'ALERT')
  assert.equal(db.observe({ ...wan, peer: null }, 5).state, 'SUSPECT')
  assert.equal(db.observe({ ...healthy, service: false }, 6).state, 'ALERT')
})

test('one current question, hold replay and release across restart and competing writers', t => {
  const open = fixture(t, 'StreamingPC')
  const db = open()
  const outage = db.observe(wan, 1)
  assert.equal(outage.state, 'AWAITING_OPERATOR')
  assert.equal(db.observe(wan, 2).revision, outage.revision)
  const [question] = questions(db)
  assert.equal(question.title, 'StreamingPC MCP no ISP')
  assert.equal(question.question, 'Have you got this covered?')
  const other = open()
  assert.deepEqual(questions(other), [question])
  const hold = reply(outage, 'hold')
  assert.equal(db.decide(hold, 3).state, 'OPERATOR_HOLD')
  assert.throws(() => other.decide(reply(outage, 'help'), 4), { code: 'STALE_DECISION' })
  db.close()
  other.close()
  const reopened = open()
  assert.deepEqual(questions(reopened), [])
  const held = reopened.observe(offline, 5)
  assert.equal(held.state, 'OPERATOR_HOLD')
  assert.deepEqual(reopened.decide(hold, 6), held)
  assert.equal(reopened.decide(reply(held, 'release'), 7).state, 'ALERT')
  assert.equal(reopened.timeline(outage.incidentId).filter(e => e.decision === 'hold').length, 1)
})

test('reconnection replaces stale prompts, help sticks, consecutive health closes once', t => {
  const open = fixture(t)
  const db = open()
  const first = db.observe(wan, 1)
  db.observe(offline, 2)
  assert.deepEqual(questions(db), [])
  const next = db.observe(wan, 3)
  assert.equal(next.incidentId, first.incidentId)
  assert.equal(questions(db).length, 1)
  assert.equal(questions(db)[0].revision, next.revision)
  assert.throws(() => db.decide(reply(first, 'hold'), 4), { code: 'STALE_DECISION' })
  assert.equal(db.decide(reply(next, 'help'), 5).state, 'ALERT')
  assert.equal(db.observe(wan, 6).state, 'ALERT')
  assert.deepEqual(questions(db), [])
  assert.equal(db.observe(healthy, 7).state, 'RECOVERING')
  db.observe({ ...healthy, internet: null }, 8)
  db.observe(healthy, 9)
  assert.equal(db.observe(healthy, 10).state, 'RECOVERING')
  db.close()
  const restarted = open()
  assert.equal(restarted.observe(healthy, 11).incidentId, null)
  assert.equal(restarted.observe(healthy, 12).state, 'HEALTHY')
  assert.equal(restarted.pending().filter(e => e.result === 'RESTORED').length, 1)
  assert.notEqual(restarted.observe(wan, 13).incidentId, first.incidentId)
})

test('held recovery reports operator handling and rejects malformed or old evidence', t => {
  const open = fixture(t)
  const db = open()
  const first = db.observe(wan, 10)
  assert.throws(() => open('StreamingPC'), { code: 'MACHINE_MISMATCH' })
  for (const invalid of [{ ...wan, peer: 0 }, { ...wan, extra: true }, {}, null])
    assert.throws(() => db.observe(invalid, 11), { code: 'INVALID_INPUT' })
  assert.throws(() => db.observe(healthy, 9), { code: 'STALE_OBSERVATION' })
  assert.throws(() => db.decide(reply(first, 'release'), 11), { code: 'INVALID_DECISION' })
  assert.deepEqual(db.current(), first)
  db.decide(reply(first, 'hold'), 12)
  for (const time of [13, 14, 15]) db.observe(healthy, time)
  assert.equal(db.pending().at(-1).result, 'OPERATOR HANDLED')
})

test('a delayed hold retry cannot undo explicit release or create an extra question', t => {
  const db = fixture(t)()
  const issue = db.observe(wan, 1)
  const hold = reply(issue, 'hold')
  for (const invalid of [null, { ...hold, extra: 1 }, { ...hold, revision: '1' }, reply(issue, 'approve')])
    assert.throws(() => db.decide(invalid, 2), { code: 'INVALID_INPUT' })
  const held = db.decide(hold, 3)
  assert.throws(() => db.decide(reply(held, 'help'), 4), { code: 'INVALID_DECISION' })
  const released = db.decide(reply(held, 'release'), 5)
  assert.equal(released.state, 'AWAITING_OPERATOR')
  assert.deepEqual(db.decide(hold, 6), released)
  assert.equal(questions(db).length, 1)
  assert.equal(questions(db)[0].revision, released.revision)
  assert.equal(db.observe(healthy, 7).healthyChecks, 1)
  assert.equal(db.observe(healthy, 7).healthyChecks, 1)
  assert.deepEqual(questions(db), [])
})
