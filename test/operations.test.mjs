import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Operations, resolveTarget } from '../src/operations.mjs';

const runNode = promisify(execFile);
const request = {
  operationId: 'test-case-1', owner: 'one-owner', target: 'Atlas-7', tool: 'files.stage',
  revision: 'v1', args: { name: 'example', data: [{ a: 1, b: 2 }, false] }
};
const moduleURL = new URL('../src/operations.mjs', import.meta.url).href;

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'twin-ops-'));
  const handles = [];
  t.after(() => {
    for (const handle of handles.reverse()) handle.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const file = join(directory, 'ops.db');
  function open() {
    const store = new Operations(file, 'Atlas-7');
    handles.push(store);
    return store;
  }
  return { file, open, effect: join(directory, 'effect') };
}

test('positions resolve once, relative to the authenticated machine', () => {
  for (const [machine, other] of [['Atlas-7', 'Borealis_2'], ['Borealis_2', 'Atlas-7']]) {
    for (const [prefix, target] of [['host', machine], ['remote', other]]) {
      assert.deepEqual(resolveTarget(machine, prefix + '.files.stage', other), { target, id: 'files.stage' });
    }
  }
  assert.throws(() => resolveTarget('bad/id', 'host.files.stage'), { code: 'INVALID_MACHINE' });
  for (const ref of ['host.remote.files.stage', 'remote.host.files.stage', 'remote.remote.a',
    'host.host.a', 'Atlas-7.files.stage', 'files.stage', 'Host.files.stage', 'host.', 'host..x',
    'host.files.stage\n', 'remote.files.0', 'remote.Files.stage', null]) {
    assert.throws(() => resolveTarget('Atlas-7', ref), { code: 'INVALID_REFERENCE' });
  }
});

test('intent is durable before dispatch and canonical replay returns a detached receipt', async t => {
  const { open, file } = fixture(t);
  const store = open();
  assert.equal(store.status(request.operationId), null);
  const input = structuredClone(request);
  const pending = store.execute(input, async args => {
    const other = new Operations(file, request.target);
    try {
      assert.equal(other.status(request.operationId).state, 'UNKNOWN');
    } finally { other.close(); }
    await Promise.resolve();
    return { name: args.name };
  });
  input.args.name = 'changed';
  input.operationId = 'changed';
  const result = await pending;
  assert.deepEqual(result, { name: 'example' });
  result.name = 'mutated';
  const receipt = store.status(request.operationId);
  assert.equal(receipt.state, 'COMPLETED');
  assert.match(receipt.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(receipt.result, { name: 'example' });
  assert.equal(receipt.target, request.target);
  assert.equal(receipt.tool, request.tool);
  assert.equal(receipt.revision, request.revision);
  assert.equal(receipt.owner, request.owner);
  assert.equal(receipt.args, undefined);
  store.close();
  const reopened = open();
  const reordered = { ...request, args: { data: [{ b: 2, a: 1 }, false], name: 'example' } };
  assert.deepEqual(await reopened.execute(reordered, assert.fail), receipt.result);
  assert.deepEqual(reopened.status(request.operationId), receipt);
  assert.throws(() => new Operations(file, 'Borealis_2'), { code: 'TARGET_MISMATCH' });
});

test('conflicting owner, revision, tool or inputs fail even after completion', async t => {
  const store = fixture(t).open();
  await store.execute(request, () => null);
  for (const change of [{ tool: 'files.commit' }, { owner: 'other' }, { revision: 2 },
    { args: { name: 'example', data: [false, { a: 1, b: 2 }] } }]) {
    await assert.rejects(store.execute({ ...request, ...change }, assert.fail), { code: 'OPERATION_CONFLICT' });
  }
  assert.equal(await store.execute(request, assert.fail), null);
});

test('invalid or misdirected requests never create claims or dispatch', async t => {
  const store = fixture(t).open();
  let calls = 0;
  const callback = () => ++calls;
  await assert.rejects(store.execute({ ...request, target: 'Borealis_2' }, callback), { code: 'TARGET_MISMATCH' });
  const circular = {};
  circular.self = circular;
  for (const change of [{ target: 'host' }, { tool: 'remote.files.stage' }, { owner: '' }, { operationId: 'a\0b' },
    { revision: NaN }, { extra: true }, { args: [1] }, { args: circular }, { args: { n: Infinity } },
    { args: { n: undefined } }, { args: { n: new Date() } }, { args: { n: [, 2] } }]) {
    await assert.rejects(store.execute({ ...request, ...change }, callback), { code: 'INVALID_OPERATION' });
  }
  assert.equal(store.status(request.operationId), null);
  assert.equal(calls, 0);
});

test('a second process cannot claim an effect during dispatch or after completion', async t => {
  const { file, open } = fixture(t);
  const store = open();
  const contender = () => runNode(process.execPath, ['--input-type=module', '-e', `
    import { Operations } from '${moduleURL}';
    const ledger = new Operations(process.argv[1], 'Atlas-7');
    try {
      const result = await ledger.execute(JSON.parse(process.argv[2]), () => process.exit(7));
      console.log(result);
    } catch (err) { console.log(err.code); }
    ledger.close();
  `, file, JSON.stringify(request)]);
  let competing;
  const result = await store.execute(request, async () => {
    competing = await contender();
    return 'original';
  });
  assert.equal(result, 'original');
  assert.equal(competing.stdout.trim(), 'OPERATION_UNKNOWN');
  assert.equal((await contender()).stdout.trim(), 'original');
});

test('a throw or unusable result blocks replay until verified', async t => {
  const { open, effect } = fixture(t);
  const store = open();
  const malformed = { ...request, operationId: 'bad-result' };
  await assert.rejects(store.execute(malformed, () => ({ ok: undefined })), { code: 'OPERATION_UNKNOWN' });
  await assert.rejects(store.execute(request, () => {
    writeFileSync(effect, 'done');
    throw new Error('lost response');
  }), { code: 'OPERATION_UNKNOWN' });
  store.close();
  const next = open();
  for (const input of [request, malformed]) {
    assert.equal(next.status(input.operationId).state, 'UNKNOWN');
    await assert.rejects(next.execute(input, assert.fail), { code: 'OPERATION_UNKNOWN' });
  }
  await assert.rejects(next.reconcile({ ...request, owner: 'other' }, assert.fail), { code: 'OPERATION_CONFLICT' });
  await assert.rejects(next.reconcile(request, () => ({ verified: false, result: {} })), { code: 'OPERATION_UNKNOWN' });
  assert.equal(next.status(request.operationId).state, 'UNKNOWN');
  const result = await next.reconcile(request, async receipt => ({
    verified: readFileSync(effect, 'utf8') === 'done', result: { id: receipt.operationId }
  }));
  assert.deepEqual(result, { id: request.operationId });
  next.close();
  assert.deepEqual(await open().execute(request, assert.fail), result);
});

test('process exit after effect leaves a durable uncertain claim', async t => {
  const { file, open, effect } = fixture(t);
  await assert.rejects(runNode(process.execPath, ['--input-type=module', '-e', `
    import { Operations } from '${moduleURL}';
    import { writeFileSync } from 'node:fs';
    const store = new Operations(process.argv[1], 'Atlas-7');
    await store.execute(JSON.parse(process.argv[2]), () => {
      writeFileSync(process.argv[3], 'committed');
      process.exit(17);
    });
  `, file, JSON.stringify(request), effect]), { code: 17 });
  const store = open();
  assert.equal(readFileSync(effect, 'utf8'), 'committed');
  assert.equal(store.status(request.operationId).state, 'UNKNOWN');
  await assert.rejects(store.execute(request, assert.fail), { code: 'OPERATION_UNKNOWN' });
});

test('replay authenticates the original request without relying on the current catalog', async t => {
  const { open } = fixture(t);
  const store = open();
  const { revision, ...lookup } = request;
  assert.equal(store.replay(lookup), null);
  assert.throws(() => store.replay(request), { code: 'INVALID_OPERATION' });
  const pending = store.execute(request, () => ({ value: null }));
  assert.throws(() => store.replay(lookup), { code: 'OPERATION_UNKNOWN' });
  await pending;
  store.close();

  const next = open();
  assert.deepEqual(next.replay({ ...lookup, args: { data: [{ b: 2, a: 1 }, false], name: 'example' } }),
    { result: { value: null } });
  assert.equal(next.status(request.operationId).revision, revision);
  assert.throws(() => next.replay({ ...lookup, target: 'Borealis_2' }), { code: 'TARGET_MISMATCH' });
  for (const change of [{ owner: 'someone' }, { tool: 'file.commit' }, { args: { name: 'example' } }]) {
    assert.throws(() => next.replay({ ...lookup, ...change }), { code: 'OPERATION_CONFLICT' });
  }
  await assert.rejects(next.execute({ ...request, revision: 'v2' }, assert.fail), { code: 'OPERATION_CONFLICT' });
});

test('staging previews are returned once and never enter SQLite or its WAL, including aliases', async t => {
  const { file, open } = fixture(t);
  const store = open();
  const before = 'for-ledger-test-only-old-98367342';
  const after = 'for-ledger-test-only-new-68420170';
  const metadata = { stageId: 'original-stage-id', expectedSha256: 'a'.repeat(64), sha256: 'b'.repeat(64) };
  const stage = { ...metadata, diff: {
    firstLine: 3, removed: { count: 1, preview: before, truncated: false },
    added: { count: 2, preview: after, truncated: true }
  } };
  const retained = { ...metadata, previewRetained: false,
    diff: { firstLine: 3, removed: { count: 1 }, added: { count: 2 } } };
  const queries = [];
  for (const [tool, wrap] of [['file.stage', v => v], ['my.alias', value => ({ value })]]) {
    const input = { ...request, operationId: tool, tool, args: { content: after } };
    assert.deepEqual(await store.execute(input, () => wrap(stage)), wrap(stage));
    assert.deepEqual(store.status(tool).result, wrap(retained));
    assert.deepEqual(await store.execute(input, assert.fail), wrap(retained));
    const { revision, ...lookup } = input;
    queries.push([lookup, wrap(retained)]);
  }
  const ordinary = { value: { diff: { added: { preview: 'ordinary data' } } } };
  await store.execute(request, () => ordinary);
  assert.deepEqual(store.status(request.operationId).result, ordinary);
  function inspect(path) {
    const bytes = readFileSync(path);
    assert.equal(bytes.includes(before), false);
    assert.equal(bytes.includes(after), false);
    return bytes;
  }
  inspect(file);
  assert.ok(inspect(file + '-wal').includes(metadata.stageId));
  store.close();
  assert.ok(inspect(file).includes(metadata.stageId));
  const next = open();
  for (const [lookup, result] of queries) assert.deepEqual(next.replay(lookup), { result });
});

test('a witness can compute the same canonical digest before a claim exists', async t => {
  const store = fixture(t).open();
  const digest = store.digest(request);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(store.status(request.operationId), null);
  assert.equal(store.digest({ ...request, args: { data: [{ b: 2, a: 1 }, false], name: 'example' } }), digest);
  for (const change of [{ operationId: 'other' }, { revision: 2 }, { owner: 'other' },
    { tool: 'file.apply' }, { args: { name: 'example' } }]) {
    assert.notEqual(store.digest({ ...request, ...change }), digest);
  }
  assert.throws(() => store.digest({ ...request, target: 'Borealis_2' }), { code: 'TARGET_MISMATCH' });
  let observed;
  const pending = store.execute(request, () => {
    observed = store.status(request.operationId).digest;
    return true;
  });
  assert.equal(observed, digest);
  await pending;
  assert.equal(store.status(request.operationId).digest, digest);
});
