import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { pinRecovery, validId } from './settings.mjs'

const fields = ['service', 'internet', 'peer']
const report = 'incident_report'
const closureChecks = 3

function fail(code) {
  throw Object.assign(new Error(code), { code })
}

function validate(value, keys, now) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).length !== keys.length ||
      !keys.every(k => Object.hasOwn(value, k)) ||
      !Number.isSafeInteger(now) || now < 0 || now > 8640000000000000) fail('INVALID_INPUT')
  return new Date(now).toISOString()
}

function classify({ evidence, held, requested, incidentId }) {
  const { service, internet, peer } = evidence
  if (held) return 'OPERATOR_HOLD'
  if (service && internet && peer) return incidentId ? 'RECOVERING' : 'HEALTHY'
  if (requested || service === false || (internet === false && peer === false)) return 'ALERT'
  if (internet === false && peer) return 'AWAITING_OPERATOR'
  return 'SUSPECT'
}

export class Incidents {
  #db
  #marker
  #claim

  constructor(file, machine) {
    if (!validId(machine) || typeof file !== 'string' || !file)
      fail('INVALID_INPUT')
    this.#marker = file===':memory:' ? null : join(dirname(file),'continuity.sqlite')
    this.#db = new DatabaseSync(file)
    try {
      this.#db.exec(`
        PRAGMA busy_timeout=5000;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS supervisor (singleton INTEGER PRIMARY KEY CHECK(singleton=1), data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS journal (
          seq INTEGER PRIMARY KEY, incident TEXT, revision INTEGER, decision TEXT, data TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS one_reply ON journal(incident,revision) WHERE decision IS NOT NULL;
        CREATE TABLE IF NOT EXISTS write_receipts (
          digest TEXT PRIMARY KEY, result TEXT NOT NULL, mac TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS outbox (
          seq INTEGER PRIMARY KEY, incident TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, obsolete INTEGER DEFAULT 0
        );
      `)
      this.#db.prepare('INSERT OR IGNORE INTO supervisor VALUES(1,?)').run(JSON.stringify({
        machine, state: 'SUSPECT', incidentId: null, revision: 0, held: false, requested: false,
        evidence: { service: null, internet: null, peer: null }, observedAt: null, healthyChecks: 0
      }))
      if (this.current().machine !== machine) fail('MACHINE_MISMATCH')
    } catch (error) {
      this.close()
      throw error
    }
  }

  close() {
    if (this.#db.isOpen) this.#db.close()
  }

  current() {
    return JSON.parse(this.#db.prepare('SELECT data FROM supervisor WHERE singleton=1').get().data)
  }

  pending() {
    // Earlier journals can contain requests alongside reports. Only reports have a result.
    return this.#db.prepare("SELECT data FROM outbox WHERE obsolete=0 AND json_type(data,'$.result')='text' ORDER BY seq")
      .all().map(row => ({ ...JSON.parse(row.data), type: report }))
  }

  latestIncident() {
    return this.#db.prepare('SELECT incident FROM journal WHERE incident IS NOT NULL ORDER BY seq DESC LIMIT 1')
      .get()?.incident
  }

  timeline(incidentId) {
    if (typeof incidentId !== 'string' || !incidentId) fail('INVALID_INPUT')
    return this.#db.prepare('SELECT data FROM journal WHERE incident=? ORDER BY seq').all(incidentId)
      .map(row => JSON.parse(row.data))
  }

  observe(input, now = Date.now()) {
    const at = validate(input, fields, now)
    const evidence = Object.fromEntries(fields.map(k => [k, input[k]]))
    if (!fields.every(k => [true, false, null].includes(evidence[k]))) fail('INVALID_INPUT')
    return this.#transaction(state => {
      const last = state.observedAt && Date.parse(state.observedAt)
      if (last !== null && now < last) fail('STALE_OBSERVATION')
      const changed = fields.some(k => state.evidence[k] !== evidence[k])
      if (!changed && now === last) return
      state.evidence = evidence
      state.observedAt = at
      if (!state.incidentId && fields.some(k => evidence[k] === false)) {
        state.incidentId = randomUUID()
        const installed = this.#db.prepare("SELECT 1 FROM sqlite_master WHERE name='twin_identity'").get()
        state.recoveryProcedure = pinRecovery(this.#marker,state.machine,installed)
      }
      state.healthyChecks = state.incidentId && fields.every(k => evidence[k]) ? state.healthyChecks + 1 : 0
      this.#record(state, at, changed)
    })
  }

  decide(input, now = Date.now()) {
    const at = validate(input, ['incidentId', 'revision', 'decision'], now)
    const { incidentId, revision, decision } = input
    if (typeof incidentId !== 'string' || !incidentId || !Number.isSafeInteger(revision) || revision < 0 ||
        !['hold','release','help'].includes(decision)) fail('INVALID_INPUT')
    return this.#transaction(state => {
      const previous = this.#db.prepare('SELECT decision FROM journal WHERE incident=? AND revision=? AND decision IS NOT NULL')
        .get(incidentId, revision)
      if (previous?.decision === decision) return
      if (incidentId !== state.incidentId || revision !== state.revision) fail('STALE_DECISION')
      if (state.held !== (decision === 'release')) fail('INVALID_DECISION')
      state.held = decision === 'hold'
      state.requested = decision === 'help'
      this.#record(state, at, true, decision)
    },this.#claim)
  }

  withClaim(digest,sign,action) {
    if (this.#claim || typeof digest!=='string' || !/^[a-f0-9]{64}$/.test(digest) ||
        typeof sign!=='function' || typeof action!=='function') fail('INVALID_INPUT')
    this.#claim = {digest,sign}
    try { return action() } finally { this.#claim = undefined }
  }

  receipt(digest,verify) {
    const row = this.#db.prepare('SELECT result,mac FROM write_receipts WHERE digest=?').get(digest)
    if (!row) return undefined
    try {
      const result = JSON.parse(row.result)
      if (verify(result,row.mac)===true) return result
    } catch {}
    fail('OPERATION_UNKNOWN')
  }

  #transaction(apply,claim) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const state = this.current()
      apply(state)
      this.#db.prepare('UPDATE supervisor SET data=? WHERE singleton=1').run(JSON.stringify(state))
      if (claim) {
        const mac = claim.sign(state)
        if (typeof mac!=='string' || !/^[a-f0-9]{64}$/.test(mac)) fail('OPERATION_UNKNOWN')
        this.#db.prepare('INSERT INTO write_receipts VALUES(?,?,?)').run(claim.digest,JSON.stringify(state),mac)
      }
      this.#db.exec('COMMIT')
      return state
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  #record(state, at, changed, decision = null) {
    const { machine, incidentId, revision, held, recoveryProcedure } = state
    const closed = state.healthyChecks >= closureChecks
    if (closed) {
      Object.assign(state, { incidentId: null, held: false, requested: false, healthyChecks: 0 })
      delete state.recoveryProcedure
    }
    const next = classify(state)
    let result
    // Keep a pending decision valid through repeated identical observations.
    if (changed || state.state !== next) {
      state.state = next
      state.revision++
      if (incidentId) {
        result = closed ? (held ? 'OPERATOR HANDLED' : 'RESTORED') : 'PARTIAL'
        const record = {
          eventId: randomUUID(), type: report, machine, incidentId, revision: state.revision, createdAt: at,
          state: next, evidence: state.evidence, observedAt: state.observedAt, result
        }
        this.#db.prepare('INSERT INTO outbox(incident,type,data) VALUES(?,?,?)')
          .run(incidentId, report, JSON.stringify(record))
      }
    }
    const entry = { ...state, incidentId, recoveryProcedure, at, decision, previousRevision: revision, closed, result }
    this.#db.prepare('INSERT INTO journal(incident,revision,decision,data) VALUES(?,?,?,?)')
      .run(incidentId, revision, decision, JSON.stringify(entry))
  }
}
