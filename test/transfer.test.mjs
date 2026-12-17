import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, linkSync, mkdtempSync, openSync, readFileSync, rmSync,
  statSync, unlinkSync, writeFileSync, writeSync, fsyncSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  Transfers, canonicalTransferSpec, transferSpecDigest, deriveTransferId,
  chunkSha256, prefixSha256, receiptDigest, validateWindowsTransferPath
} from '../src/transfer.mjs';

const MiB = 1024 * 1024;
const zeros = '0'.repeat(64);
const pinA = 'a'.repeat(64);
const pinB = 'b'.repeat(64);

function sha(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function spec(change = {}) {
  const base = {
    source: { machine: 'Atlas-7', path: 'C:\\in.bin', size: MiB, sha256: sha(Buffer.alloc(MiB)) },
    destination: { machine: 'Borealis_2', path: 'D:\\out.bin' },
    mode: 'create'
  };
  return {
    ...base, ...change,
    source: { ...base.source, ...(change.source || {}) },
    destination: { ...base.destination, ...(change.destination || {}) }
  };
}

function claim(inputSpec = spec(), change = {}) {
  const base = {
    operationId: 'transfer-op-1', owner: 'owner-one', localPin: pinA, peerPin: pinB,
    spec: inputSpec, ...change
  };
  const internal = {
    operationId: base.operationId, owner: base.owner,
    sourceMachine: inputSpec.source.machine, destinationMachine: inputSpec.destination.machine,
    sourcePin: pinA, destinationPin: pinB, specDigest: transferSpecDigest(inputSpec)
  };
  return { ...base, transferId: deriveTransferId(internal) };
}

class FixtureProvider {
  constructor(root) {
    this.root = root;
    this.parentId = 'volume-7:file-11';
    this.claims = new Map();
    this.commitCalls = 0;
    this.mode = 'normal';
  }
  local(path) {
    return join(this.root, basename(path.replaceAll('\\', '/')));
  }
  claimDestination(destination, transferId, leafKey) {
    if (this.mode === 'unsupported') {
      throw Object.assign(new Error('PROTECTED_STATE'), { code: 'PROTECTED_STATE' });
    }
    const finalPath = this.local(destination.path);
    if (existsSync(finalPath)) {
      throw Object.assign(new Error('DESTINATION_EXISTS'), { code: 'DESTINATION_EXISTS' });
    }
    const claimKey = this.parentId + ':' + leafKey;
    const tempPath = join(this.root, '.twin-transfer-' + transferId);
    if (!existsSync(tempPath)) writeFileSync(tempPath, Buffer.alloc(0), { flag: 'wx' });
    this.claims.set(transferId, { claimKey, tempPath, finalPath });
    return { claimKey, tempPath, parentIdentity: this.parentId };
  }
  resume(row) {
    const entry = this.claims.get(row.transferId) || {
      claimKey: row.claimKey, tempPath: row.tempPath, finalPath: this.local(row.spec.destination.path)
    };
    this.claims.set(row.transferId, entry);
    return readFileSync(entry.tempPath);
  }
  append(row, offset, bytes) {
    const entry = this.claims.get(row.transferId);
    const fd = openSync(entry.tempPath, 'r+');
    try {
      writeSync(fd, bytes, 0, bytes.length, offset);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  readTemp(row) {
    return readFileSync(this.claims.get(row.transferId).tempPath);
  }
  inspectFinal(row) {
    const path=this.local(row.spec.destination.path)
    return existsSync(path)?readFileSync(path):null
  }
  commit(row) {
    this.commitCalls += 1;
    const entry = this.claims.get(row.transferId) || {
      tempPath: row.tempPath, finalPath: this.local(row.spec.destination.path)
    };
    if (this.mode === 'uncertain') return { status: 'uncertain' };
    if (existsSync(entry.finalPath)) {
      const bytes = readFileSync(entry.finalPath);
      if (bytes.length === row.spec.source.size && sha(bytes) === row.spec.source.sha256) {
        return { status: 'exact', size: bytes.length, sha256: sha(bytes) };
      }
      return { status: 'uncertain' };
    }
    linkSync(entry.tempPath, entry.finalPath);
    const bytes = readFileSync(entry.finalPath);
    if (bytes.length !== row.spec.source.size || sha(bytes) !== row.spec.source.sha256) {
      return { status: 'uncertain' };
    }
    unlinkSync(entry.tempPath);
    return { status: 'created', size: bytes.length, sha256: sha(bytes) };
  }
  cleanup(row) {
    const entry = this.claims.get(row.transferId);
    if (entry && existsSync(entry.tempPath)) unlinkSync(entry.tempPath);
  }
  destinationAbsent(row) {
    return !existsSync(this.local(row.spec.destination.path));
  }
}

function fixture(t, { data = Buffer.alloc(MiB), providerMode = 'normal' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'twin-transfer-'));
  const db = join(root, 'transfers.db');
  const provider = new FixtureProvider(root);
  provider.mode = providerMode;
  const sourceState = {
    identity: 'source-volume:file-9', size: data.length, sha256: sha(data), path: 'source-fixture'
  };
  const events = [];
  const handles = [];
  t.after(() => {
    for (const handle of handles.reverse()) handle.close();
    rmSync(root, { recursive: true, force: true });
  });
  function open(machine = 'Borealis_2', overrides = {}) {
    const store = new Transfers(db, machine, {
      protectedPath: () => false,
      assertPresent: () => ({ ...sourceState }),
      witness: (row, event) => events.push([row.transferId, event]),
      destination: provider,
      ...overrides
    });
    handles.push(store);
    return store;
  }
  return { root, db, data, provider, sourceState, events, open };
}

test('canonical spec bytes and published digest vector are byte exact', () => {
  const vector = spec({
    source: { path: 'C:\\in.bin', sha256: zeros },
    destination: { path: 'D:\\out.bin' }
  });
  const expected = '53454e54494f4e43452d4c494e4b322d535045432f310073373a41746c61732d3773393a433a5c696e2e62696e75313034383537363b7336343a' +
    '30'.repeat(64) + '7331303a426f7265616c69735f327331303a443a5c6f75742e62696e73363a637265617465';
  assert.equal(canonicalTransferSpec(vector).toString('hex'), expected);
  assert.equal(transferSpecDigest(vector), 'f23a5070274d3cf87ff4e066a63e95092f8fdff793b2f4d8553a98884b8b3bae');
  assert.equal(prefixSha256(Buffer.alloc(0)), '72276fefa96278feee9741cfe7183d0320585ddd707072f09cfe5c00f557eb91');
});

test('spec validation is closed and Unicode is well formed but not normalized', () => {
  const decomposed = spec({ destination: { path: 'D:\\e\u0301.bin' } });
  const composed = spec({ destination: { path: 'D:\\é.bin' } });
  assert.notEqual(transferSpecDigest(decomposed), transferSpecDigest(composed));
  for (const invalid of [
    { ...spec(), extra: true },
    spec({ source: { extra: true } }),
    spec({ destination: { extra: true } }),
    spec({ mode: 'replace' }),
    spec({ source: { sha256: 'A'.repeat(64) } }),
    spec({ destination: { path: 'D:\\bad\uD800.bin' } })
  ]) assert.throws(() => transferSpecDigest(invalid), { code: 'INVALID_TRANSFER' });
  assert.throws(() => transferSpecDigest(spec({ source: { size: MiB - 1 } })), { code: 'TRANSFER_TOO_LARGE' });
  assert.throws(() => transferSpecDigest(spec({ source: { size: 16 * MiB + 1 } })), { code: 'TRANSFER_TOO_LARGE' });
});

test('Windows path syntax and alias exclusions fail closed', () => {
  for (const path of ['C:\\ok\\file.bin', 'z:\\é.bin']) assert.equal(validateWindowsTransferPath(path), path);
  for (const path of [
    'relative.bin', '\\\\server\\share\\x', '\\\\?\\C:\\x', '\\\\.\\C:\\x',
    'C:\\a\\..\\x', 'C:\\a\\.\\x', 'C:\\a\\\\x', 'C:\\CON', 'C:\\aux.txt',
    'C:\\x:stream', 'C:\\bad.', 'C:\\bad ', 'C:/x', 'C:\\x*', 'C:\\x\u0001'
  ]) assert.throws(() => validateWindowsTransferPath(path), { code: 'INVALID_TRANSFER' });
});

test('claim binding, immutable operation mapping, replay and restart are durable', t => {
  const f = fixture(t);
  const outgoing = f.open('Atlas-7');
  const c = claim();
  const first = outgoing.claimOutgoing(c);
  assert.equal(first.state, 'OFFERED');
  assert.equal(first.direction, 'OUT');
  assert.equal(first.operationId, c.operationId);
  assert.equal(first.owner, c.owner);
  assert.equal(first.sourcePin, pinA);
  assert.equal(first.destinationPin, pinB);
  assert.deepEqual(outgoing.claimOutgoing(c), first);
  outgoing.close();
  assert.deepEqual(f.open('Atlas-7').inspect(c.transferId), first);
  const changed = claim(spec({ destination: { path: 'D:\\other.bin' } }), {
    operationId: c.operationId
  });
  assert.throws(() => f.open('Atlas-7').claimOutgoing(changed), { code: 'TRANSFER_CONFLICT' });
  assert.throws(() => f.open('Atlas-7').claimOutgoing({ ...c, transferId: 'f'.repeat(64) }), { code: 'TRANSFER_CONFLICT' });
});

test('one inbound and outbound slot and one destination claim are enforced', t => {
  const f = fixture(t);
  const inbound = f.open('Borealis_2');
  const first = claim();
  const accepted = inbound.acceptIncoming({
    ...first, localPin: pinB, peerPin: pinA
  });
  assert.equal(accepted.state, 'ACCEPTED');
  const secondSpec = spec({
    source: { path: 'C:\\two.bin' },
    destination: { path: 'D:\\two.bin' }
  });
  const second = claim(secondSpec, { operationId: 'transfer-op-2' });
  const blocked={ ...second, localPin: pinB, peerPin: pinA };
  assert.throws(() => inbound.acceptIncoming(blocked), { code: 'TRANSFER_BUSY' });
  const denied=inbound.refuseIncoming(blocked,'TRANSFER_BUSY');
  assert.equal(denied.receipt.code,'TRANSFER_BUSY');
  assert.equal(denied.claimKey,null);
  assert.deepEqual(inbound.inspect(first.transferId),accepted);
  const restored=f.open('Borealis_2');
  assert.deepEqual(restored.acceptIncoming(blocked),denied);
  assert.deepEqual(restored.inspect(first.transferId),accepted);

  const g = fixture(t);
  const out = g.open('Atlas-7');
  out.claimOutgoing(first);
  assert.throws(() => out.claimOutgoing(second), { code: 'TRANSFER_BUSY' });
});

test('unsupported destination provider and protected paths fail before a claim', t => {
  const f = fixture(t, { providerMode: 'unsupported' });
  const incoming = f.open('Borealis_2');
  const c = claim();
  assert.throws(() => incoming.acceptIncoming({ ...c, localPin: pinB, peerPin: pinA }), { code: 'PROTECTED_STATE' });
  assert.equal(incoming.inspect(c.transferId), null);

  const g = fixture(t);
  const protectedStore = g.open('Borealis_2', { protectedPath: () => true });
  assert.throws(() => protectedStore.acceptIncoming({ ...c, localPin: pinB, peerPin: pinA }), { code: 'PROTECTED_STATE' });
});

test('source identity, size and hash are guarded and rechecked', t => {
  const bytes = Buffer.alloc(MiB, 3);
  const f = fixture(t, { data: bytes });
  const c = claim(spec({ source: { size: bytes.length, sha256: sha(bytes) } }));
  const out = f.open('Atlas-7');
  out.claimOutgoing(c);
  f.sourceState.identity = 'changed';
  assert.throws(() => out.beginSending(c.transferId, 0, prefixSha256(Buffer.alloc(0))), { code: 'SOURCE_CHANGED' });

  const missing = f.open('Atlas-7', {
    assertPresent: () => { throw Object.assign(new Error('SOURCE_NOT_FOUND'), { code: 'SOURCE_NOT_FOUND' }); }
  });
  const other = claim(spec({ source: { path: 'C:\\missing.bin', size: bytes.length, sha256: sha(bytes) } }), {
    operationId: 'missing-op'
  });
  assert.throws(() => missing.claimOutgoing(other), { code: 'SOURCE_NOT_FOUND' });
});

test('32 KiB append ordering, chunk digest, durable prefix and restart resume', t => {
  const data = Buffer.alloc(MiB, 7);
  const f = fixture(t, { data });
  const inputSpec = spec({ source: { size: data.length, sha256: sha(data) } });
  const c = claim(inputSpec);
  const incoming = f.open('Borealis_2');
  incoming.acceptIncoming({ ...c, localPin: pinB, peerPin: pinA });
  const first = data.subarray(0, 32768);
  assert.throws(() => incoming.append({
    transferId: c.transferId, offset: 1, bytes: first,
    chunkSha256: chunkSha256(c.transferId, 1, first)
  }), { code: 'CHUNK_OUT_OF_ORDER' });
  assert.throws(() => incoming.append({
    transferId: c.transferId, offset: 0, bytes: first, chunkSha256: zeros
  }), { code: 'CHUNK_HASH_MISMATCH' });
  const row = incoming.append({
    transferId: c.transferId, offset: 0, bytes: first,
    chunkSha256: chunkSha256(c.transferId, 0, first)
  });
  assert.equal(row.offset, 32768);
  assert.equal(row.prefixSha256, prefixSha256(first));
  incoming.close();
  const resumed = f.open('Borealis_2').resume(c.transferId);
  assert.equal(resumed.offset, 32768);
  assert.equal(resumed.prefixSha256, prefixSha256(first));
  assert.throws(() => resumed.prefixSha256 = zeros);
});

test('final remainder length is exact and full hash is verified before COMMITTING', t => {
  const size = MiB + 1;
  const data = Buffer.alloc(size, 9);
  const f = fixture(t, { data });
  const inputSpec = spec({ source: { size, sha256: sha(data) } });
  const c = claim(inputSpec);
  const store = f.open('Borealis_2');
  store.acceptIncoming({ ...c, localPin: pinB, peerPin: pinA });
  let offset = 0;
  while (offset < data.length) {
    const bytes = data.subarray(offset, Math.min(offset + 32768, data.length));
    store.append({
      transferId: c.transferId, offset, bytes,
      chunkSha256: chunkSha256(c.transferId, offset, bytes)
    });
    offset += bytes.length;
  }
  const committing = store.prepareCommit(c.transferId);
  assert.equal(committing.state, 'COMMITTING');
  assert.equal(committing.offset, size);

  const bad = fixture(t, { data });
  const badSpec = spec({ source: { size, sha256: '1'.repeat(64) } });
  const badClaim = claim(badSpec, { operationId: 'bad-hash-op' });
  const badStore = bad.open('Borealis_2');
  badStore.acceptIncoming({ ...badClaim, localPin: pinB, peerPin: pinA });
  for (let offset = 0; offset < data.length; offset += 32768) {
    const bytes = data.subarray(offset, Math.min(offset + 32768, data.length));
    badStore.append({ transferId: badClaim.transferId, offset, bytes, chunkSha256: chunkSha256(badClaim.transferId, offset, bytes) });
  }
  assert.throws(() => badStore.prepareCommit(badClaim.transferId), { code: 'TRANSFER_HASH_MISMATCH' });
});

test('create-only commit, terminal replay and result delivery survive restart', t => {
  const data = Buffer.alloc(MiB, 5);
  const f = fixture(t, { data });
  const inputSpec = spec({ source: { size: data.length, sha256: sha(data) } });
  const c = claim(inputSpec);
  const store = f.open('Borealis_2');
  store.acceptIncoming({ ...c, localPin: pinB, peerPin: pinA });
  for (let offset = 0; offset < data.length; offset += 32768) {
    const bytes = data.subarray(offset, offset + 32768);
    store.append({ transferId: c.transferId, offset, bytes, chunkSha256: chunkSha256(c.transferId, offset, bytes) });
  }
  store.prepareCommit(c.transferId);
  const done = store.complete(c.transferId);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.receipt.state, 'completed');
  assert.equal(done.receipt.size, data.length);
  assert.equal(done.receipt.sha256, sha(data));
  assert.match(done.receipt.receiptDigest, /^[a-f0-9]{64}$/);
  assert.equal(f.provider.commitCalls, 1);
  assert.deepEqual(store.complete(c.transferId), done);
  assert.equal(f.provider.commitCalls, 1);
  const delivered = store.markResultDelivered(c.transferId, done.receipt);
  assert.equal(delivered.resultDelivered, true);
  store.close();
  assert.deepEqual(f.open('Borealis_2').inspect(c.transferId), delivered);
});

test('recovery of an incomplete stage never publishes a partial destination', t => {
  const f=fixture(t)
  const store=f.open()
  const c=claim(spec({source:{sha256:sha(f.data)}}))
  store.acceptIncoming({...c,localPin:pinB,peerPin:pinA})
  const entry=f.provider.claims.get(c.transferId)
  const recovered=store.recoverCommit(c.transferId)
  assert.equal(existsSync(entry.finalPath),false)
  assert.equal(f.provider.commitCalls,0)
  assert.equal(recovered.state,'ACCEPTED')
})

test('resume refuses a changed acknowledged prefix or torn tail without moving the ledger', t => {
  const f=fixture(t)
  const store=f.open()
  const c=claim(spec({source:{sha256:sha(f.data)}}))
  store.acceptIncoming({...c,localPin:pinB,peerPin:pinA})
  const entry=f.provider.claims.get(c.transferId)
  const bytes=f.data.subarray(0,32768)
  const row=store.append({transferId:c.transferId,offset:0,bytes,chunkSha256:chunkSha256(c.transferId,0,bytes)})
  for(const replacement of [Buffer.alloc(0),Buffer.alloc(32768,11),Buffer.alloc(32769)]){
    writeFileSync(entry.tempPath,replacement)
    assert.throws(()=>store.resume(c.transferId),{code:'TRANSFER_UNCERTAIN'})
    assert.deepEqual(store.inspect(c.transferId),row)
    assert.equal(existsSync(entry.finalPath),false)
  }
})

test('commit recovery seals exact destination and different destination is uncertain', t => {
  const data = Buffer.alloc(MiB, 4);
  const f = fixture(t, { data });
  const inputSpec = spec({ source: { size: data.length, sha256: sha(data) } });
  const c = claim(inputSpec);
  const store = f.open('Borealis_2');
  store.acceptIncoming({ ...c, localPin: pinB, peerPin: pinA });
  const entry = f.provider.claims.get(c.transferId);
  writeFileSync(entry.finalPath, data);
  const recovered = store.recoverCommit(c.transferId);
  assert.equal(recovered.state, 'COMPLETED');
  assert.equal(recovered.receipt.offset,data.length);
  assert.equal(f.provider.commitCalls,0);

  const g = fixture(t, { data });
  const c2 = claim(inputSpec, { operationId: 'different-op' });
  const uncertain = g.open('Borealis_2');
  uncertain.acceptIncoming({ ...c2, localPin: pinB, peerPin: pinA });
  writeFileSync(g.provider.claims.get(c2.transferId).finalPath, Buffer.from('different'));
  assert.equal(uncertain.recoverCommit(c2.transferId).state, 'UNCERTAIN');
  assert.equal(readFileSync(g.provider.claims.get(c2.transferId).finalPath, 'utf8'), 'different');
});

test('cancel wins before COMMITTING and loses afterward', t => {
  const data = Buffer.alloc(MiB, 2);
  const f = fixture(t, { data });
  const inputSpec = spec({ source: { size: data.length, sha256: sha(data) } });
  const c = claim(inputSpec);
  const store = f.open('Borealis_2');
  store.acceptIncoming({ ...c, localPin: pinB, peerPin: pinA });
  const canceled = store.cancel(c.transferId, 'TRANSFER_CANCELED');
  assert.equal(canceled.state, 'CANCELED');
  assert.equal(canceled.receipt.code, 'TRANSFER_CANCELED');
  assert.throws(() => store.append({
    transferId: c.transferId, offset: 0, bytes: data.subarray(0, 32768),
    chunkSha256: chunkSha256(c.transferId, 0, data.subarray(0, 32768))
  }), { code: 'TRANSFER_CANCELED' });

  const g = fixture(t, { data });
  const c2 = claim(inputSpec, { operationId: 'commit-race-op' });
  const after = g.open('Borealis_2');
  after.acceptIncoming({ ...c2, localPin: pinB, peerPin: pinA });
  for (let offset = 0; offset < data.length; offset += 32768) {
    const bytes = data.subarray(offset, offset + 32768);
    after.append({ transferId: c2.transferId, offset, bytes, chunkSha256: chunkSha256(c2.transferId, offset, bytes) });
  }
  after.prepareCommit(c2.transferId);
  assert.equal(after.cancel(c2.transferId, 'TRANSFER_CANCELED').state, 'COMPLETED');
});

test('canceled claim releases only with closed cleanup proof', t => {
  const f = fixture(t);
  const c = claim();
  const store = f.open('Borealis_2');
  store.acceptIncoming({ ...c, localPin: pinB, peerPin: pinA });
  store.cancel(c.transferId, 'TRANSFER_CANCELED');
  assert.throws(() => store.releaseCanceled(c.transferId, { peerReceiptMatches: false, pinsCurrent: true }), {
    code: 'RECONCILIATION_REQUIRED'
  });
  const released = store.releaseCanceled(c.transferId, { peerReceiptMatches: true, pinsCurrent: true });
  assert.equal(released.claimKey, null);
});

test('old-pin rows become HELD durably and held precedence survives restart', t => {
  const f = fixture(t);
  const c = claim();
  const store = f.open('Borealis_2');
  store.acceptIncoming({ ...c, localPin: pinB, peerPin: pinA });
  const held = store.holdStaleEnrollment({ localPin: 'c'.repeat(64), peerPin: pinA });
  assert.equal(held.count, 1);
  assert.equal(store.inspect(c.transferId).state, 'HELD');
  assert.equal(store.inspect(c.transferId).receipt.code, 'RECONCILIATION_REQUIRED');
  store.close();
  const reopened = f.open('Borealis_2');
  assert.throws(() => reopened.resume(c.transferId), { code: 'RECONCILIATION_REQUIRED' });
  assert.throws(() => reopened.acceptIncoming({ ...c, localPin: 'c'.repeat(64), peerPin: pinA }), {
    code: 'RECONCILIATION_REQUIRED'
  });
});

test('receipt digest binds nullability and unknown local lookup is stable', t => {
  const c = claim();
  const body = {
    transferId: c.transferId, operationId: c.operationId, owner: c.owner,
    sourceMachine: c.spec.source.machine, destinationMachine: c.spec.destination.machine,
    sourcePin: pinA, destinationPin: pinB, specDigest: transferSpecDigest(c.spec),
    state: 'canceled', offset: 0, size: null, sha256: null, code: 'TRANSFER_CANCELED'
  };
  assert.match(receiptDigest(body), /^[a-f0-9]{64}$/);
  assert.notEqual(receiptDigest(body), receiptDigest({ ...body, code: null }));
  const f = fixture(t);
  assert.equal(f.open().inspect('f'.repeat(64)), null);
  assert.throws(() => f.open().resume('f'.repeat(64)), { code: 'TRANSFER_UNKNOWN' });
});

for (const outcome of ['linked', 'unproven', 'intent-only']) {
  test('restart during commit preserves the decision on replay and late cancel: ' + outcome, t => {
    const f = fixture(t);
    const c = claim(spec({ source: { size: f.data.length, sha256: sha(f.data) } }));
    const input = { ...c, localPin: pinB, peerPin: pinA };
    const id = c.transferId;
    const store = f.open();
    store.acceptIncoming(input);
    for (let offset = 0; offset < f.data.length; offset += 32768) {
      const bytes = f.data.subarray(offset, offset + 32768);
      store.append({ transferId: id, offset, bytes, chunkSha256: chunkSha256(id, offset, bytes) });
    }
    store.prepareCommit(id);
    const entry = f.provider.claims.get(id);
    if (outcome === 'linked') linkSync(entry.tempPath, entry.finalPath);
    if (outcome === 'unproven') f.provider.mode = 'uncertain';
    store.close();
    const reopened = f.open();
    assert.equal(reopened.inspect(id).state, 'COMMITTING');
    const replay = reopened.acceptIncoming(input);
    const after = reopened.cancel(id);
    assert.equal(after.state, outcome === 'unproven' ? 'UNCERTAIN' : 'COMPLETED');
    assert.deepEqual(replay.receipt, after.receipt);
    assert.deepEqual(reopened.resume(id).receipt, after.receipt);
    assert.equal(f.provider.commitCalls, 1);
    if (outcome !== 'unproven') assert.deepEqual(readFileSync(entry.finalPath), f.data);
  });
}
