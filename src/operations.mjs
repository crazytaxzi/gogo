import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { types } from 'node:util';

function failure(code, cause) {
  return Object.assign(new Error(code, { cause }), { code });
}

function requireValid(condition, code = 'INVALID_OPERATION') {
  if (!condition) throw failure(code);
}

import { validId as machineName, validPeer } from './settings.mjs';

function toolId(id) {
  return typeof id === 'string' && /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/.test(id)
    && !/^(host|remote)\./.test(id);
}

export function resolveTarget(machine, ref, other) {
  requireValid(machineName(machine), 'INVALID_MACHINE');
  const parts = typeof ref === 'string' && /^(host|remote)\.(.+)$/.exec(ref);
  requireValid(parts && toolId(parts[2]), 'INVALID_REFERENCE');
  if (parts[1] === 'remote') requireValid(validPeer(machine,other), 'PEER_UNAVAILABLE');
  return { target: parts[1] === 'host' ? machine : other, id: parts[2] };
}

function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.isWellFormed()
    && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
}

function record(value) {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Build JSON without invoking getters, toJSON or other user callbacks. Reject
// lossy conversions so distinct invalid inputs cannot alias a valid receipt.
export function canonical(value, ancestors = new Set()) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  requireValid(typeof value === 'object' && !types.isProxy(value));
  requireValid(ancestors.size < 128 && !ancestors.has(value));
  ancestors.add(value);
  const array = Array.isArray(value);
  requireValid(array || record(value));
  const keys = Object.keys(value);
  requireValid(Reflect.ownKeys(value).length === keys.length + Number(array));
  if (array) requireValid(keys.length === value.length);
  else keys.sort();
  const children = keys.map((key, index) => {
    if (array) requireValid(key === String(index));
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    requireValid(Object.hasOwn(descriptor, 'value'));
    const child = canonical(descriptor.value, ancestors);
    return array ? child : JSON.stringify(key) + ':' + child;
  });
  ancestors.delete(value);
  return array ? '[' + children.join(',') + ']' : '{' + children.join(',') + '}';
}

function prepare(input, machine, { lookup = false } = {}) {
  requireValid(record(input));
  const serialized = canonical(input);
  const request = JSON.parse(serialized);
  const { operationId, target, owner, tool, revision, args } = request;
  requireValid(Object.keys(request).length === (lookup ? 5 : 6) && identifier(operationId)
    && identifier(owner) && toolId(tool) && machineName(target) && record(args));
  requireValid(target === machine, 'TARGET_MISMATCH');
  if (lookup) return request;
  requireValid(identifier(revision) || (Number.isSafeInteger(revision) && revision >= 0));
  const digest = createHash('sha256').update(serialized).digest('hex');
  return { operationId, target, owner, tool, revision, digest, args };
}

// Identify stage receipts by shape because a catalog alias may use any tool ID.
// Construct the retained summary before binding data to a SQLite statement.
function retainedResult(result) {
  if (!record(result)) return result;
  const stage = record(result.value) ? result.value : result;
  const { stageId, expectedSha256, sha256, diff } = stage;
  if (typeof stageId !== 'string' || typeof expectedSha256 !== 'string'
      || typeof sha256 !== 'string' || !record(diff)) return result;
  const summary = {
    stageId, expectedSha256, sha256, previewRetained: false,
    diff: { firstLine: diff.firstLine, removed: { count: diff.removed.count }, added: { count: diff.added.count } }
  };
  return stage === result ? summary : { ...result, value: summary };
}

export class Operations {
  #db;
  #machine;

  constructor(file, machine) {
    requireValid(machineName(machine), 'INVALID_MACHINE');
    requireValid(typeof file === 'string' && file.length > 0 && !file.includes('\0'));
    this.#machine = machine;
    try {
      this.#db = new DatabaseSync(file, { timeout: 5000 });
      const { journal_mode } = this.#db.prepare('PRAGMA journal_mode = WAL').get();
      requireValid(file === ':memory:' || journal_mode === 'wal', 'LEDGER_UNAVAILABLE');
      this.#db.exec(`
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS operations_identity (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1), machine TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS operations (
          operationId TEXT PRIMARY KEY, target TEXT NOT NULL, owner TEXT NOT NULL,
          tool TEXT NOT NULL, revision TEXT NOT NULL, digest TEXT NOT NULL,
          createdAt TEXT NOT NULL, completedAt TEXT, result TEXT,
          CHECK ((result IS NULL) = (completedAt IS NULL))
        ) STRICT;
      `);
      this.#db.prepare('INSERT INTO operations_identity VALUES (1, ?) ON CONFLICT DO NOTHING').run(machine);
      const identity = this.#db.prepare('SELECT machine FROM operations_identity WHERE singleton = 1').get();
      requireValid(identity.machine === machine, 'TARGET_MISMATCH');
    } catch (cause) {
      this.close();
      if (cause.code === 'TARGET_MISMATCH') throw cause;
      throw failure('LEDGER_UNAVAILABLE', cause);
    }
  }

  close() {
    if (this.#db?.isOpen) this.#db.close();
  }

  digest(input) {
    return prepare(input, this.#machine).digest;
  }

  count() { return this.#db.prepare('SELECT count(*) AS n FROM operations').get().n; }

  status(operationId) {
    requireValid(identifier(operationId));
    const row = this.#db.prepare('SELECT * FROM operations WHERE operationId = ?').get(operationId);
    if (!row) return null;
    const { result, revision, ...receipt } = row;
    receipt.revision = JSON.parse(revision);
    receipt.state = result === null ? 'UNKNOWN' : 'COMPLETED';
    if (result !== null) receipt.result = JSON.parse(result);
    return receipt;
  }

  #existing({ operationId, digest }) {
    const receipt = this.status(operationId);
    requireValid(receipt, 'OPERATION_NOT_FOUND');
    requireValid(receipt.digest === digest, 'OPERATION_CONFLICT');
    return receipt;
  }

  // The catalog may since have changed or deleted the tool. Authenticate
  // against the revision on the claim without authorizing any new effect.
  replay(input) {
    const lookup = prepare(input, this.#machine, { lookup: true });
    const receipt = this.status(lookup.operationId);
    if (!receipt) return null;
    const request = prepare({ ...lookup, revision: receipt.revision }, this.#machine);
    requireValid(request.digest === receipt.digest, 'OPERATION_CONFLICT');
    requireValid(receipt.state === 'COMPLETED', 'OPERATION_UNKNOWN');
    return { result: receipt.result };
  }

  async #complete(request, getResult, seal) {
    try {
      const serialized = canonical(await getResult());
      const response = JSON.parse(serialized);
      const retained = retainedResult(response);
      const result = retained === response ? serialized : canonical(retained);
      // A concurrent verifier may win the race. Only the winner may
      // return a transient preview to its caller.
      const now = new Date().toISOString();
      const completedAt = seal?.(JSON.parse(result),now) ?? now;
      const { changes } = this.#db.prepare(`
        UPDATE operations SET result = ?, completedAt = ?
        WHERE operationId = ? AND digest = ? AND result IS NULL
      `).run(result, completedAt, request.operationId, request.digest);
      if (changes === 1) return response;
      const receipt = this.#existing(request);
      requireValid(receipt.state === 'COMPLETED', 'OPERATION_UNKNOWN');
      return receipt.result;
    } catch (cause) {
      throw failure('OPERATION_UNKNOWN', cause);
    }
  }

  async execute(input, callback, seal, createdAt = new Date().toISOString()) {
    requireValid(typeof callback === 'function');
    const request = prepare(input, this.#machine);
    const { operationId, target, owner, tool, revision, digest, args } = request;
    // A single autocommitted INSERT is the claim. SQL NULL represents an
    // uncertain effect even across a hard exit. JSON null is stored as text.
    const { changes } = this.#db.prepare(`
      INSERT INTO operations(operationId, target, owner, tool, revision, digest, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(operationId) DO NOTHING
    `).run(operationId, target, owner, tool, JSON.stringify(revision), digest, createdAt);
    if (changes === 1) return this.#complete(request, () => callback(args), seal);
    const receipt = this.#existing(request);
    requireValid(receipt.state === 'COMPLETED', 'OPERATION_UNKNOWN');
    return receipt.result;
  }

  // Internal only. The trusted verifier checks a provider receipt or the
  // actual postcondition. No negative observation ever releases a claim.
  async reconcile(input, verify, seal) {
    requireValid(typeof verify === 'function');
    const request = prepare(input, this.#machine);
    const receipt = this.#existing(request);
    if (receipt.state === 'COMPLETED') return receipt.result;
    return this.#complete(request, async () => {
      const evidence = await verify(receipt, request.args);
      requireValid(record(evidence) && evidence.verified === true && Object.hasOwn(evidence, 'result'));
      return evidence.result;
    }, seal);
  }
}
