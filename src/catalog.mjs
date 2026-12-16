import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

function check(ok, code = 'INVALID_DEFINITION') {
  if (!ok) throw Object.assign(new Error(code), { code })
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const plain = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype
const text = (v, max) => typeof v === 'string' && v.length <= max && v.trim() &&
  v.isWellFormed() && !v.includes('\0')
const identifier = id => text(id, 160) && /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/.test(id)
const exact = (v, required, optional = []) => plain(v) && required.every(k => Object.hasOwn(v,k)) &&
  Reflect.ownKeys(v).every(k => required.includes(k) || optional.includes(k))
const dense = v => Array.isArray(v) && Object.keys(v).length === v.length && Array.from(v.keys()).every(i => Object.hasOwn(v,i))

// Normalize object order before hashing so a JSON round trip cannot create a fork.
function canonical(value, depth = 0) {
  check(depth <= 32)
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value
  if (typeof value === 'string') {
    check(value.isWellFormed())
    return value
  }
  if (dense(value)) return value.map(v => canonical(v, depth+1))
  check(plain(value) && Reflect.ownKeys(value).length === Object.keys(value).length)
  return Object.fromEntries(Object.keys(value).sort().map(k => [k,canonical(value[k],depth+1)]))
}

function definition(input, handlers) {
  check(exact(input,['id','title','description','handler'],['tags','inputSchema']))
  const {id,title,description,handler} = input
  check(identifier(id) && text(title,256) && text(description,8192) && handlers.has(handler))
  const result = {id,title,description,handler}
  if (Object.hasOwn(input,'tags')) {
    const {tags} = input
    check(dense(tags) && tags.length <= 64 && tags.every(s => text(s,80)) && new Set(tags).size === tags.length)
    result.tags = [...tags].sort()
  }
  if (Object.hasOwn(input,'inputSchema')) {
    const schema = input.inputSchema
    check(plain(schema) && schema.type === 'object')
    if (Object.hasOwn(schema,'properties')) check(plain(schema.properties))
    if (Object.hasOwn(schema,'required')) {
      check(dense(schema.required) && schema.required.every(k => text(k,256)) &&
        new Set(schema.required).size === schema.required.length)
    }
    result.inputSchema = canonical(schema)
    check(Buffer.byteLength(JSON.stringify(result.inputSchema)) <= 65536)
  }
  return result
}

function event(parents, definition, enabled, deleted) {
  const body = {parents,definition,enabled,deleted}
  return {revision:digest(body), ...body}
}

// A resolution must join independent branches. Treating an ancestor as
// another tip would let a malformed snapshot cross the deletion barrier.
function checkBranches(parents,seen) {
  const heads = new Set(parents)
  const visited = new Set()
  const stack = [...parents]
  while (stack.length) {
    const revision = stack.pop()
    if (visited.has(revision)) continue
    visited.add(revision)
    for (const ancestor of seen.get(revision).parents) {
      check(!heads.has(ancestor))
      stack.push(ancestor)
    }
  }
}

// The graph, including deletions, is append-only. One tip is live. Multiple
// tips are a quarantine whose CAS token covers every outstanding branch.
function project(tips) {
  if (!tips.length) return null
  const chosen = tips.find(t => t.deleted) ?? tips[0]
  const conflict = tips.length > 1
  return {
    ...chosen.definition,
    revision: conflict ? digest(tips.map(t => t.revision)) : chosen.revision,
    enabled: !conflict && chosen.enabled,
    deleted: chosen.deleted,
    conflict,
  }
}

function manifestLine({enabled,deleted,conflict,...fields}) {
  return JSON.stringify(fields)
}

import { validId } from './settings.mjs'

export class Catalog {
  #db
  #claim
  #handlers

  constructor(file, machine, handlers) {
    check(validId(machine), 'INVALID_MACHINE')
    check(text(file,4096), 'INVALID_FILE')
    check(dense(handlers) && handlers.every(h => text(h,160)), 'INVALID_HANDLERS')
    this.#handlers = new Set(handlers)
    this.#db = new DatabaseSync(file, {timeout:5000})
    try {
      this.#db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS write_receipts(digest TEXT PRIMARY KEY, result TEXT NOT NULL, mac TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS changes(
          revision TEXT PRIMARY KEY, tool TEXT NOT NULL, depth INTEGER NOT NULL, body TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS changes_tool ON changes(tool,revision);
        CREATE TABLE IF NOT EXISTS superseded(revision TEXT PRIMARY KEY REFERENCES changes) STRICT;
        CREATE VIEW IF NOT EXISTS tips AS
          SELECT * FROM changes WHERE revision NOT IN (SELECT revision FROM superseded);
        CREATE VIRTUAL TABLE IF NOT EXISTS discovery USING fts5(tool,title,description,tags,revision UNINDEXED);
      `)
      this.rebuildIndex()
    } catch (e) {
      this.close()
      throw e
    }
  }

  close() {
    if (this.#db.isOpen) this.#db.close()
  }

  // Management writes are synchronous. Include the provider acknowledgement
  // in the same transaction as the catalog event, including no-op toggles.
  withClaim(digest, sign, apply) {
    check(!this.#claim,'WRITE_IN_PROGRESS')
    this.#claim={digest,sign}
    try { return apply() } finally { this.#claim=undefined }
  }

  receipt(digest, verify) {
    const row=this.#db.prepare('SELECT result,mac FROM write_receipts WHERE digest=?').get(digest)
    if (!row) return
    const result=JSON.parse(row.result)
    check(verify(result,row.mac),'OPERATION_UNKNOWN')
    return result
  }

  #transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      if (this.#claim) this.#db.prepare('INSERT INTO write_receipts VALUES(?,?,?)')
        .run(this.#claim.digest,JSON.stringify(value),this.#claim.sign(value))
      this.#db.exec('COMMIT')
      return value
    } catch (e) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
      throw e
    }
  }

  #tips(id) {
    check(identifier(id),'INVALID_ID')
    return this.#db.prepare('SELECT body FROM tips WHERE tool=? ORDER BY revision')
      .all(id).map(r => JSON.parse(r.body))
  }

  get(id) {
    return project(this.#tips(id))
  }

  // Individual versions are for inspection. Only get(id) describes readiness
  // and supplies the combined revision needed to resolve a conflict.
  branches(id) {
    return this.#tips(id).map(tip => project([tip]))
  }

  list() {
    const byTool = new Map()
    for (const {tool,body} of this.#db.prepare('SELECT tool,body FROM tips ORDER BY tool,revision').iterate()) {
      if (!byTool.has(tool)) byTool.set(tool,[])
      byTool.get(tool).push(JSON.parse(body))
    }
    return Array.from(byTool.values(),project).filter(row => row.conflict || !row.deleted)
  }

  #index(row) {
    if (row.enabled && this.#handlers.has(row.handler)) {
      this.#db.prepare('INSERT INTO discovery VALUES(?,?,?,?,?)')
        .run(row.id,row.title,row.description,(row.tags ?? []).join(' '),row.revision)
    }
  }

  rebuildIndex() {
    this.#transaction(() => {
      this.#db.exec('DELETE FROM discovery')
      for (const row of this.list()) this.#index(row)
    })
  }

  search(query,limit=3) {
    check(text(query,1024) && Number.isSafeInteger(limit) && limit >= 1 && limit <= 100,'INVALID_QUERY')
    const terms = query.match(/[\p{L}\p{N}]+/gu)
    if (!terms) return []
    const match = terms.map(t => '"' + t + '"*').join(' AND ')
    return this.#db.prepare(`
      SELECT changes.body FROM discovery JOIN changes ON changes.revision=discovery.revision
      WHERE discovery MATCH ? ORDER BY bm25(discovery,8,4,1,3), discovery.tool LIMIT ?
    `).all(match,limit).map(({body}) => project([JSON.parse(body)]))
  }

  #append(change,depth) {
    const {revision,definition:{id},parents} = change
    const added = this.#db.prepare('INSERT INTO changes VALUES(?,?,?,?) ON CONFLICT(revision) DO NOTHING')
      .run(revision,id,depth,JSON.stringify(change))
    if (!added.changes) return false
    for (const parent of parents) {
      this.#db.prepare('INSERT OR IGNORE INTO superseded VALUES(?)').run(parent)
    }
    return true
  }

  #refresh(id) {
    this.#db.prepare('DELETE FROM discovery WHERE tool=?').run(id)
    const row = this.get(id)
    this.#index(row)
    return row
  }

  #write(id,expected,action,input,resolvedEnabled) {
    const tips = this.#tips(id)
    const current = project(tips)
    check((current?.revision ?? null) === expected,'STALE_REVISION')
    if (action === 'resolve') check(current?.conflict,'NO_CONFLICT')
    else {
      check(!current?.conflict,'CONFLICT')
      check(!current?.deleted,'DELETED')
      check(current || action === 'put','NOT_FOUND')
    }
    const deleted = action === 'remove' || (action === 'resolve' && input === null)
    const def = deleted || action === 'toggle' ? tips[0].definition : definition(input,this.#handlers)
    check(def.id === id)
    const requested = action === 'toggle' ? input : resolvedEnabled
    const enabled = !deleted && (requested ?? current?.enabled ?? true)
    if (action === 'toggle' && enabled === current.enabled) return current
    const change = event(tips.map(t => t.revision),def,enabled,deleted)
    const {depth} = this.#db.prepare('SELECT coalesce(max(depth),0)+1 depth FROM changes WHERE tool=?').get(id)
    this.#append(change,depth)
    return this.#refresh(id)
  }

  put(input,expectedRevision=null) {
    check(identifier(input?.id))
    return this.#transaction(() => this.#write(input.id,expectedRevision,'put',input))
  }

  setEnabled(id,enabled,expectedRevision) {
    check(typeof enabled === 'boolean','INVALID_ENABLED')
    return this.#transaction(() => this.#write(id,expectedRevision,'toggle',enabled))
  }

  remove(id,expectedRevision) {
    return this.#transaction(() => this.#write(id,expectedRevision,'remove'))
  }

  resolve(id,revision,input,enabled=true) {
    check(typeof enabled === 'boolean','INVALID_ENABLED')
    return this.#transaction(() => this.#write(id,revision,'resolve',input,enabled))
  }

  exportChanges() {
    const changes = this.#db.prepare('SELECT body FROM changes ORDER BY depth,revision')
      .all().map(({body}) => JSON.parse(body))
    return {version:1,changes,digest:digest(changes)}
  }

  // Validate the entire ancestry independently of the receiver's local state.
  // The digest detects truncation. Authentication belongs to the peer link.
  #validate(packet) {
    check(exact(packet,['version','changes','digest']) && packet.version === 1 && dense(packet.changes))
    const seen = new Map()
    const changes = packet.changes.map(raw => {
      check(exact(raw,['revision','parents','definition','enabled','deleted']))
      const {revision,parents,enabled,deleted} = raw
      check(!seen.has(revision) && dense(parents) && typeof enabled === 'boolean' &&
        typeof deleted === 'boolean' && !(enabled && deleted))
      const def = definition(raw.definition,this.#handlers)
      let depth = 1
      for (const [i,parent] of parents.entries()) {
        const ancestor = seen.get(parent)
        check(ancestor?.id === def.id && (i === 0 || parents[i-1] < parent))
        check(parents.length > 1 || !ancestor.deleted)
        depth = Math.max(depth,ancestor.depth+1)
      }
      if (!parents.length) check(enabled)
      if (parents.length > 1) checkBranches(parents,seen)
      if (deleted) check(JSON.stringify(def) === JSON.stringify(seen.get(parents[0]).definition))
      const change = event(parents,def,enabled,deleted)
      check(change.revision === revision)
      seen.set(revision,{id:def.id,depth,deleted,parents,definition:def})
      return change
    })
    check(digest(changes) === packet.digest)
    return changes.map(change => ({change,depth:seen.get(change.revision).depth}))
  }

  merge(packet) {
    let entries
    try { entries = this.#validate(packet) }
    catch { throw Object.assign(new Error('Invalid catalog import'),{code:'INVALID_IMPORT'}) }
    return this.#transaction(() => {
      const dirty = new Set()
      for (const {change,depth} of entries) {
        if (this.#append(change,depth)) dirty.add(change.definition.id)
      }
      for (const id of dirty) this.#refresh(id)
      return dirty.size
    })
  }

  exportManifest() {
    return this.list().filter(row => !row.conflict)
      .map(row => (row.enabled ? '' : '# ') + manifestLine(row)).join('\n')
  }

  applyManifest(source) {
    check(typeof source === 'string','INVALID_MANIFEST')
    return this.#transaction(() => {
      const rows = this.list().filter(row => !row.conflict)
      const lines = source === '' ? [] : source.replace(/\r?\n$/,'').split(/\r?\n/)
      check(lines.length === rows.length,'INVALID_MANIFEST')
      for (const [i,row] of rows.entries()) {
        const enabled = !lines[i].startsWith('# ')
        check(lines[i].replace(/^# /,'') === manifestLine(row),'INVALID_MANIFEST')
        if (enabled !== row.enabled) this.#write(row.id,row.revision,'toggle',enabled)
      }
    })
  }
}
