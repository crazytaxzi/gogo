# Local MCP reference

[Overview](../README.md) · [Architecture](ARCHITECTURE.md) · [Verification](TESTING.md)

## Connect a trusted local client

Start `node src/main.mjs --machine Node-A --state <absolute-directory>` from the repository root. Substitute a real, private test directory. Select a distinct installation ID such as `Node-B` for a second worker and give it **different state**. Use the same ID when reopening an existing directory. See the [installation ID rules](ARCHITECTURE.md). The process accepts newline-delimited JSON-RPC over stdio. Do not send HTTP headers or log lines to its input. The worker can access files available to the account running it.

Send these messages individually, waiting for each request's response. The initialized notification has no response. The implementation negotiates `2025-11-25` and `2025-06-18`.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"local-check","version":"1.0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"capabilities.search","arguments":{"query":"system","limit":3}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"capabilities.describe","arguments":{"ref":"host.system.info"}}}
{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.system.info","args":{}}}}
```

Expect a tool list, search matches, a description with an input schema and a local system report. Check for a JSON-RPC `error` or a tool result with `isError` before using `structuredContent`. Close the input stream when finished.

## Profiles and addressing

| Default tool | Arguments inside `params.arguments` |
| --- | --- |
| `capabilities.search` | Nonblank `query` and optional `limit` from 1 through 50. The saved search limit supplies the default, initially 3. |
| `capabilities.describe` | `ref` |
| `capabilities.read` | `ref` and optional `args` for a read-only handler |
| `capabilities.run` | `ref`, `target`, `operationId` and any required handler fields in `args` |

Enable the compact profile with `--compact` or the saved preference. Search stays the same. Restart the worker after changing its title, profile, default search limit or expected peer ID. Call `capabilities.define` with `mode` set to `describe`, `read` or `run` for the other operations. Omitting the mode describes the reference. `define` is the dispatch interface, not a code loader.

Use `host.` for the local installation. A write's `target` must match its installation ID. Use a distinct operation ID of 1–128 ASCII letters, digits, underscores or hyphens per intent. Keep it unchanged on a retry. The JSON-RPC request ID only correlates messages. `remote.mcp.heart` requires an enrolled, authenticated peer with an observed state. A saved peer ID alone does not advertise a destination. Ordinary remote tools are unavailable.

## Handler inventory

Prefix the following IDs with `host.` for calls. Always fetch the current schema before writing.

| IDs | Use |
| --- | --- |
| `system.info`, `mcp.heart` | Local OS and resources, or last incident and supervisor observations |
| `file.inspect`, `file.hash` | Metadata or SHA-256 for an absolute path |
| `file.read` | Byte range, default 8,192 bytes, maximum 65,536. Advance by the bytes returned. Use `base64` for raw bytes. |
| `directory.list`, `file.search` | Up to 100 immediate entries, or recursive filename matching with a 4,096-entry scan bound |
| `catalog.list`, `catalog.branches` | Page through definitions with `offset` and `limit`, or inspect branches by unprefixed `id` |
| `catalog.create`, `catalog.edit` | Bind `id`, `title`, `description` and `handler` to a built-in local handler. Edits also need `expectedRevision`. |
| `catalog.enable`, `catalog.disable`, `catalog.delete` | Require `id` and `expectedRevision`. Disabled entries remain visible to catalog inspection. |
| `catalog.resolve` | Supply `id`, current `expectedRevision` and selected branch revision as `choice`. Check the chosen branch for deletion before resolving. |
| `incident.decide` | Supply current `incidentId`, integer `revision` and `decision` of `hold`, `help` or `release`. Refresh on a stale decision. |
| `operation.status` | Look up a mutation by `operationId`. The status view omits the original arguments and result payload. |

## Desktop field on local health reads

Call `host.mcp.heart` through either read profile. The `desktop` object describes the current local observation separately from incident evidence. It never contains an account or session identifier.

| Status | Meaning |
| --- | --- |
| `unconfigured` | This worker has no desktop observer. This is normal for standalone stdio. |
| `waiting` | No fresh reply from the intended physical session. |
| `unavailable` | The agent replied but its desktop cannot receive input. |
| `ready` | A recent positive observation. `ageMs` includes transport time and must be under 3,000. |
| `stopped` | The monitor stopped. |
| `unknown` | The observer response failed validation, expired in transit or timed out. |

Keep desktop-dependent work pending unless the session can be independently revalidated. A successful background call can coexist with any of these statuses.

## Reversible file edits

Use a disposable, single-linked, regular UTF-8 file up to 1 MiB on a filesystem with hard links. Use the same absolute `path` throughout. Each mutation below has its own operation ID.

1. Read `file.hash`. Run `file.stage` with `path`, `expectedSha256` from that read and the proposed `content`. Review the preview and retain the stage ID and both digests.
2. Run `file.apply` with `path`, `stageId`, original `expectedSha256` and candidate `sha256`. Verify the actual file digest. The target can briefly disappear during replacement.
3. To reverse an applied change, run `file.rollback` with `path`, `stageId` and the **applied** digest in `expectedSha256`. Verify the original bytes.
4. If an interrupted move left the path missing, preserve the sibling stage. Inspect the receipt and any competing copy. `file.recover` takes `path` and `stageId` and restores the verified original only when the target is absent. Never delete a competing version to force recovery.
5. When evidence and rollback copies are no longer needed, `file.discard` with `path` and `stageId` permanently removes that stage. It leaves the target unchanged.

A repeated receipt can describe an earlier success even after a rollback. Query current state independently. Stop on conflicting input or an uncertain outcome. Do not invent another operation ID to bypass a conflict. See [the replay check](../scripts/Verify-Replay.mjs) for an executable example.
