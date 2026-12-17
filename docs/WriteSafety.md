# Write claims and recovery

Local MCP writes carry a stable operation ID and installation target. The worker binds them to its local owner scope. Standalone stdio relies on the trusted parent, and the Windows broker checks the connecting account, integrity level and session. It records the resolved handler, catalog revision, canonical request and creation time before calling a provider. A second request with different inputs, owner, target or tool cannot use that claim. The original receipt remains available after a catalog edit, disable or deletion. Text staging retains hashes, stage ID and line counts. Only the initial successful text-staging caller can receive a transient preview.

## Witness placement

Select the witness **before the first setup or service start**. The default is the canonical state directory path plus `.write-witness.sqlite`, a sibling file. For machine-image recovery, supply `--write-witness` and an absolute file path on an independently retained, locally mounted volume outside the image restoration boundary. Use the same binding for setup, console, broker, worker, health probe and peer adapter. The embedding API option is `writeWitnessPath`. Create the parent directory first, restrict it to the service identity and trusted administrators, and let enrollment create the file exclusively. SQLite needs reliable local filesystem locking and durable flushes. The process running the worker needs write access to that directory for SQLite sidecars. Native installer provisioning, device independence and service-account ACLs require installed-machine verification.

The continuity store binds the witness path, installation secret and file identity. An independent writer database serializes reservations and records authenticated, encrypted inputs and retained outcomes. The service stores the encryption and provider authentication key in its protected continuity database. Protect both locations and restrict OS access to their backups. File or disk encryption at rest is a separate deployment control.

A missing, substituted or differently configured witness cannot initialize a fresh write history over an enrolled installation. Older installations without a witness binding require reconciliation before writes resume. Preserve existing files if startup reports `STATE_DISCONTINUITY` or `UNSAFE_STATE`. A missing witness directory itself may prevent startup. Keep the witness for the installation's lifetime and retain it past retirement while any outstanding claim, backup or successor could still act.

## Transfer bytes between local workers

Connect directly to the source and destination workers in separate [MCP sessions](INTERFACES.md#profiles-and-addressing). Run `host.file.hash` and `host.file.read` on the source. Run `host.file.stage_binary` for candidates up to 1 MiB, or `host.file.stage_binary_parts` for candidates from 1 MiB through 16 MiB, then run any follow-up write on the destination using that installation's machine ID as `target`. The client carries the bytes between sessions. If the destination already has an owner definition or deletion named `file.stage_binary`, it keeps that catalog entry on upgrade. Describe the reference to confirm the handler. If needed, bind `file.stage_binary` to a new name in the [local toolbox](Toolbox.md).

Choose an existing, writable regular file as the destination. Use an absolute local path without symlinks, protected state or reserved `.twin-` components. Both the original and candidate may be empty and are limited to 1,048,576 bytes each. Applying requires a single-link destination, permission to create sibling files and a filesystem that supports hard links. The path is briefly absent during replacement, so pause other writers and any readers that require continuous access. The workflow replaces file contents and takes an existing destination as a prerequisite.

1. Hash the source with `host.file.hash` and retain its `size` and `sha256`. Start `host.file.read` at `offset: 0` with `encoding: "base64"`. Request up to 65,536 bytes per call. The [response budget](INTERFACES.md#response-budgets-and-continuation) can shorten the page.
2. Check that each reply's `offset`, `size` and `encoding` match the requested offset, the recorded size and `base64`. Decode each `data` page separately and check that its decoded length matches `bytes`. Advance `offset` by `bytes` and stop on `eof`. After losing a read reply, request the first offset you have yet to accept and append each verified page once. After a source change, an invalid page or zero progress before `eof`, discard the partial buffer and hash and read the source again. For `RESULT_TOO_LARGE`, reduce `length` or raise the response budget.
3. Concatenate the decoded bytes in offset order. Compare the total length and SHA-256 of the complete buffer with the source's recorded `size` and `sha256`. On mismatch, discard the assembled bytes and start again with a stable source. Encode the verified buffer once as standard padded base64 for `contentBase64`. The encoding must be canonical, with no whitespace or URL-safe substitutions, and is limited to 1,398,104 characters. Use an empty string for an empty candidate.
4. Hash the destination with `host.file.hash`. Pass the destination `path`, its digest as `expectedSha256`, the verified source digest as `sha256` and `contentBase64` to `host.file.stage_binary`. The stage retains copies of the original and candidate in a sibling directory. The reply and retained outcome contain only `stageId`, `expectedSha256`, `sha256` and the decoded length `bytes`. The write witness encrypts the canonical request, including `contentBase64`. Protect the source pages, staged files and client buffers as you would the original files.

`INVALID_INPUT` indicates invalid arguments or a noncanonical encoding. `FILE_TOO_LARGE` indicates that the original or the decoded candidate exceeds the byte limit. On `HASH_MISMATCH`, review the source buffer and destination before proceeding. `NO_CHANGE` means the destination already has the candidate's digest. After a recorded refusal, use a new operation ID for a new request.

### Stage a larger existing binary from verified parts

For a verified candidate from 1,048,576 through 16,777,216 bytes, split it into sibling files beside the existing destination. Name them `transfer-{sha256}-{index}.part`, where `sha256` is the complete candidate digest and `index` starts at zero. Each part is exactly 1,048,576 bytes except the final part. Create each absent part with `file.create_binary`, or place it through another reviewed local process, then verify its digest and identity.

Call `host.file.stage_binary_parts` with the destination `path`, complete candidate `size` and `sha256`, and the destination digest as `expectedSha256`. The handler rechecks every part through stable descriptors, rechecks earlier parts after later reads, verifies the complete digest, and confirms the destination identity before retaining `original` and `candidate` in the ordinary sibling stage. Staging never changes the destination and never removes a part. The returned receipt has the same `stageId`, `expectedSha256`, `sha256` and `bytes` fields as `file.stage_binary`; use the existing apply, rollback, recover and discard tools.

Keep the parts until the stage operation has a settled durable receipt. An identical retry under that operation ID replays the receipt after a worker restart without reading the parts, even if they have since been removed. A new operation ID always performs fresh part and destination checks.

### Disposable example

With a writable `C:\scratch` directory on each example machine, create the source on the source machine and the existing destination on the destination machine. These commands refuse to overwrite existing files.

```powershell
# Run on the source machine.
node -e "require('node:fs').writeFileSync('C:/scratch/source.bin', Buffer.from([0,255,128,65,42]), {flag:'wx'})"
# Run on the destination machine.
node -e "require('node:fs').writeFileSync('C:/scratch/destination.bin', Buffer.from([67,39,0]), {flag:'wx'})"
```

Send these requests to the initialized source worker in a standard session. The second read uses `offset: 2` because the first page returns two bytes.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.file.hash","args":{"path":"C:\\scratch\\source.bin"}}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.file.read","args":{"path":"C:\\scratch\\source.bin","offset":0,"length":2,"encoding":"base64"},"maxResponseBytes":2048}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.file.read","args":{"path":"C:\\scratch\\source.bin","offset":2,"length":3,"encoding":"base64"},"maxResponseBytes":2048}}}
```

The pages return `AP8=` and `gEEq`. This Node.js example reassembles those two `data` fields and checks against the digest and size returned by `host.file.hash`.

```js
const { createHash } = require('node:crypto')
const source = { size: 5, sha256: '11a89792d21747aede3716425fecdcbb5c1e1564de3840e4c7caa71c195783d5' }
const bytes = Buffer.concat(['AP8=', 'gEEq'].map(data => Buffer.from(data, 'base64')))
if (bytes.length !== source.size || createHash('sha256').update(bytes).digest('hex') !== source.sha256) {
  throw new Error('Source hash or size mismatch')
}
const contentBase64 = bytes.toString('base64') // AP+AQSo=
```

Send the destination hash request to the initialized destination worker in a compact session. Confirm its digest is `29db495ce942479c0a12fa12bedde654ec405c08fab5f7e4423f61af352cad2b` before submitting the stage request. Replace `Destination-1` with the destination's actual machine ID. In a standard session, use `capabilities.read` and `capabilities.run` and omit `mode`.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"capabilities.define","arguments":{"mode":"read","ref":"host.file.hash","args":{"path":"C:\\scratch\\destination.bin"}}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"capabilities.define","arguments":{"mode":"run","ref":"host.file.stage_binary","target":"Destination-1","operationId":"transfer-stage-1","args":{"path":"C:\\scratch\\destination.bin","contentBase64":"AP+AQSo=","expectedSha256":"29db495ce942479c0a12fa12bedde654ec405c08fab5f7e4423f61af352cad2b","sha256":"11a89792d21747aede3716425fecdcbb5c1e1564de3840e4c7caa71c195783d5"}}}}
```

### Apply, verify and clean up

Keep the stage reply and use its `stageId` with the same destination path. Assign a distinct operation ID to each planned write. If a write reply disappears, check `host.operation.status` with that operation ID on the same installation, then retry the identical request under the same operation ID to recover its outcome. Preserve the stage and witness if the outcome is uncertain. A new operation ID would make a new claim.

| Action | Destination arguments and follow-up |
| --- | --- |
| `host.file.apply` | Pass `path`, `stageId`, `expectedSha256` and `sha256` from the stage request and reply. Read `host.file.hash` afterward and check the digest against the verified source digest. |
| `host.file.rollback` | Pass `path`, `stageId` and the applied candidate digest as `expectedSha256`. Verify the destination hash against the original digest afterward. |
| `host.file.recover` | Use `path` and `stageId` to restore the verified original after an interrupted move, when the destination is missing and the stage contains the required evidence. Keep the stage for review afterward. |
| `host.file.discard` | Pass `path` and `stageId` only after verifying the destination, settling any uncertain claims and deciding the rollback copy is no longer needed. Discard permanently deletes the stage and its rollback copy. |

If a stage is partial, tampered with or fails verification, retain the folder and its witness for reconciliation. Cleanup of a verified stage is a separate write. It leaves the destination bytes alone and cannot substitute for resolving an unknown apply or rollback.

## Create a binary file at a new path

Use `host.file.create_binary` for explicit creation at an absent destination. Rehearse in a private, writable disposable directory on the destination installation. Pass an absolute, normalized local `path` under a parent directory that already exists. The worker needs write access to that directory and a filesystem that supports hard links. The path must be free of symlinks, protected state, reserved `.twin-` components and unsafe Windows device names or aliases.

Set private permissions before running the tool. The parent directory and every ancestor must remain stable and trusted through creation and any later reconciliation. Use a location where no other person or process can rename a directory in the path, redirect the path or alter the tool's private sibling files between checks. Keep those permissions in place until the operation is settled.

Pass `contentBase64` as standard canonical padded base64 and `sha256` as the lowercase SHA-256 of its decoded bytes. The limits are 1,048,576 decoded bytes and 1,398,104 encoded characters. An empty string creates a zero-byte file when `sha256` is the digest of an empty buffer. When transferring from another worker, assemble and verify the entire source buffer before submitting the request as described in [Transfer bytes between local workers](#transfer-bytes-between-local-workers).

Send this request to the initialized destination worker in a standard session. Replace `Destination-1` with the destination machine ID and use an absent path under your disposable directory. In a compact session, use `capabilities.define` and set `mode` to `run`.

```jsonl
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"capabilities.run","arguments":{"ref":"host.file.create_binary","target":"Destination-1","operationId":"transfer-create-1","args":{"path":"C:\\scratch\\new-binary.bin","contentBase64":"AP+AQSo=","sha256":"11a89792d21747aede3716425fecdcbb5c1e1564de3840e4c7caa71c195783d5"}}}}
```

The successful reply contains this `structuredContent`. The retained outcome records the same metadata.

```json
{"created":true,"sha256":"11a89792d21747aede3716425fecdcbb5c1e1564de3840e4c7caa71c195783d5","bytes":5}
```

Verify the new file with `host.file.hash` and compare its size and digest with the creation result. The worker publishes a verified, flushed sibling file through an exclusive hard link. If another writer creates the destination in the same stable directory first, the link fails and preserves that file. Directory swaps and changes to the private sibling files between filesystem checks are outside the supported workflow. Creation has no undo or delete tool. There is no stage to apply, roll back or discard. If an owner definition or deletion already uses `file.create_binary`, it keeps the catalog entry on upgrade. Describe the handler before use and bind the creation handler under a new name in the [local toolbox](Toolbox.md) if needed.

For `EEXIST`, inspect the existing destination before choosing a new absent path. For `UNSAFE_PATH` or `PROTECTED_STATE`, review the path and use a separate disposable location. For `ENOENT` or `ENOTDIR`, check the parent directory. For `INVALID_INPUT` or `FILE_TOO_LARGE`, check the encoding, path syntax and size limits. For `HASH_MISMATCH`, hash the verified decoded bytes again. Use a new operation ID for a new request after any recorded refusal.

If the reply disappears, check `host.operation.status` and retry the identical request under the same operation ID on the same installation. The encrypted witness binds the request and a nonce before publication. Unsealed creation can be reconciled only from a matching sibling proof, hard-link identity and verified bytes. After sealing the outcome, cleanup removes a proof only if it still matches the claim and target. For `OPERATION_UNKNOWN`, preserve the file, witness and proof and stop writing on that installation pending reconciliation. A matching target digest alone is insufficient to infer that the original operation created the file.

## Assemble a new binary file from verified parts

Use `host.file.assemble_binary` to create an absent destination from 1,048,577 to 16,777,216 bytes (over 1 MiB, up to 16 MiB). Choose an absolute, normalized destination path under an existing, private directory on a trusted local filesystem with hard-link support. Keep that directory, its ancestors and the parts stable through assembly and reconciliation. Put every part next to the destination. Keep all paths free of symlinks, protected state and reserved `.twin-` components. Each part must be a regular, single-link file and on POSIX must be owned by the worker account. An existing destination remains in place.

1. Verify the complete source bytes and retain their `size` and SHA-256. When reading the bytes from a different worker, use the source read and hash checks in [Transfer bytes between local workers](#transfer-bytes-between-local-workers).
2. Split the verified bytes into 1 MiB (1,048,576-byte) parts. The final part holds the remaining bytes and is a full 1 MiB for an exact multiple. Name each part `transfer-<full-sha256>-<index>.part`, using the lowercase digest of the complete source and a zero-based decimal index without padding. Preview the part paths and record each part's byte count and SHA-256 alongside the full digest.
3. Deliver missing parts with `host.file.create_binary` on the destination installation. Use each part's absolute path, canonical base64 and its own SHA-256. Assign a distinct stable operation ID to each part. Verify the destination part with `host.file.hash` after creation. To resume, use the same full digest and directory and reuse only parts whose byte counts and digests match the recorded values. Stop on a mismatched part. After a lost reply, settle the original claim before deciding whether the part is missing.
4. Once every part verifies, run `host.file.assemble_binary` with the absent destination `path`, the total `size` and the full `sha256`. Assign a separate stable operation ID to assembly. The worker derives the part names from the digest and size, checks them, and publishes through an exclusive hard link only after the complete size and digest match. The result contains `created: true`, `bytes` and `sha256`. Verify the destination with `host.file.hash` and compare both size and digest with the source.

### Disposable two-part example

This Node.js example previews part names and digests for a synthetic 1,048,577-byte source. Use `parts[index].toString('base64')` for that part's creation request and use the displayed per-part digest as its `sha256`.

```js
const { createHash } = require('node:crypto')
const sha256 = data => createHash('sha256').update(data).digest('hex')
const partSize = 1024 * 1024
const source = Buffer.alloc(partSize + 1, 0xa5)
source[partSize] = 0xff
const fullDigest = sha256(source)
const parts = [source.subarray(0, partSize), source.subarray(partSize)]
for (const [index, part] of parts.entries()) {
  console.log(`transfer-${fullDigest}-${index}.part`, part.length, sha256(part))
}
```

After verifying the two parts under `C:\scratch`, use an absent destination in the same private directory. Substitute the destination installation's machine ID for `Destination-1`. A compact session uses `capabilities.define` with `mode: "run"` and the same remaining arguments.

```jsonl
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"capabilities.run","arguments":{"ref":"host.file.assemble_binary","target":"Destination-1","operationId":"fixture-assemble-1","args":{"path":"C:\\scratch\\assembly.bin","size":1048577,"sha256":"8290693b68ea1c3885eae70763d710272c0b75ed1668156672b628a52adab8d3"}}}}
```

For a recorded `ENOENT`, verify the expected part path and deliver the missing part. For `HASH_MISMATCH`, check part lengths, order and digests against the preview. For `FILE_CHANGED`, stop part writes and reverify the parts before a new attempt. For `NOT_FILE`, `UNSAFE_PATH` or `PROTECTED_STATE`, review the directory and part safety. For `EEXIST`, check the existing destination and choose a separate absent path if you still need a new file. Use a new operation ID for a fresh request after a recorded refusal.

For a lost assembly reply, retry the identical request on the same installation with the same operation ID. Reconciliation after publication uses the bound destination proof and destination bytes. It can verify the outcome even if the parts are unavailable. If the worker reports `OPERATION_UNKNOWN`, preserve the witness, destination, parts and any proof for manual reconciliation before attempting another write. A replayed success reports the original result. Read the destination again if you need to verify its current contents.

Assembly keeps all source parts. Retain them until the destination hash is verified and the operation is settled. The operator handles part cleanup afterward through the approved local workflow. Use a new file on the same local filesystem for this procedure. Cross-volume workflows, replacing a large existing file and transfers beyond the size limit require separate support and qualification.

## Lost replies

Retry the identical request on the original machine. On an acknowledged write, the worker authenticates the original result. A recorded preflight refusal for recovery or discard replays as the same refusal even if the filesystem later changes. If the OS reports a busy file during read-only preparation, the worker records `EBUSY`. Check the refusal with `operation.status`. After releasing the lock, review the current file and submit a fresh operation ID. Reusing the previous ID returns its original refusal. A busy error after the write starts can leave an unknown outcome. Reconcile that operation before trying another write.

The status tool returns a summary. It omits canonical arguments, raw provider results and preview contents.

When the ledger shows an uncertain claim, the worker first looks for its sealed outcome. The catalog, incident and job providers commit a result authenticated for the exact claim inside their own effect transaction. Reconciliation can verify that provider receipt even after later provider changes. File staging checks the nonce reserved for this claim, the stage binding and both versions' hashes. Apply and rollback check the bound stage, displaced inode evidence and current target hash. Recovery and discard compare the recorded precondition and filesystem proof. After a partial discard or a race during recovery, ambiguous evidence leaves the original claim uncertain. An identical target digest by itself cannot identify which writer installed the target. Keep the stage and any retained proof until reconciliation. These checks inspect local supported providers. Future remote providers need their own authenticated operation-bound receipt or validated postcondition.

Before admitting a fresh operation, the worker verifies the complete set of witness and local claim IDs, their input bindings and retained results. An incomplete claim or damaged receipt blocks fresh effects. A crash between reservation and ledger insertion may leave an unmatched claim. Keep that installation offline for investigation. Changing the operation ID cannot clear the block.

## Restore and handoff

1. Stop writers before restoring files. Preserve the latest independently retained witness and provider records. During a state-tree restore, exclude the witness and its SQLite sidecars from the rollback.
2. Compare the recovered installation with the independently retained latest history. Preserve the owner, physical target, installation binding, claims, encryption key and original provider receipts. File-identity replacement or lost key material can require controlled recovery outside the worker. Keep the original media and journal intact.
3. With the complete original installation and witness available, retry each uncertain operation under its original ID. Reconcile from the recorded outcome, provider receipt or filesystem postcondition. Keep writes suspended if evidence is missing or inconsistent. There is no automatic reset that trusts an older snapshot.
4. A local embedding can call `app.fenceWriter()` on the successor handle. It verifies the full history and advances the writer generation under an exclusive SQLite lock. A handle holding an earlier generation cannot reserve another operation, seal a result or take ownership back. All claims must already be settled for this local handoff. Cross-machine transfer of outstanding work requires F02 qualification.

**Whole-machine restore.** If a machine image includes both the state tree and its sibling witness, restoring that image can rewind both consistently. A local comparison cannot determine their freshness. Keep the restored service stopped until the independently retained latest witness and provider history have been reconciled. If there is no independent record, keep write operations disabled. The default sibling provides automatic detection for state-tree rollback while it survives independently. It cannot certify freshness after a coordinated rewind. Moving state and witness together to new media also requires verification of file identities and installation continuity.
