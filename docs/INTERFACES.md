# Local MCP reference

[Overview](../README.md) · [Architecture](ARCHITECTURE.md) · [Verification](TESTING.md)

## Connect a trusted local client

Start `node src/main.mjs --machine Node-A --state <absolute-directory>` from the repository root. Substitute a real, private test directory. Select a distinct installation ID such as `Node-B` for a second worker and give it **different state**. Use the same ID when reopening an existing directory. See the [installation ID rules](ARCHITECTURE.md). The process accepts newline-delimited JSON-RPC over stdio. Do not send HTTP headers or log lines to its input. The worker can access files available to the account running it.

### Modern client

Use MCP `2026-07-28` for stateless requests. Include the protocol version and client capabilities in `params._meta` on each request. A client can call `server/discover` for the supported versions, tool capability and machine identity, or call `tools/list` directly. An unsupported version produces error `-32022` with the requested and supported versions.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}
```

Completed results include `resultType: "complete"` and `_meta["io.modelcontextprotocol/serverInfo"]`. Discover and list responses have a zero cache lifetime so a client can refresh changes to the active profile or known targets. See [MCP discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover) and [protocol version compatibility](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning).

### Legacy client

For `2025-11-25` or `2025-06-18`, send `initialize` followed by `notifications/initialized`. Send each message individually and wait for request replies. The notification has no reply. Both discovery paths report the same machine identity and expose the same active tool schemas.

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
| `capabilities.search` | Nonblank `query`, optional rank-window `limit` from 1 through 50, optional continuation `offset` and optional `maxResponseBytes`. The saved search limit supplies the default, initially 3. |
| `capabilities.describe` | `ref` |
| `capabilities.read` | `ref`, optional handler `args` and optional `maxResponseBytes` |
| `capabilities.run` | `ref`, `target`, `operationId` and any required handler fields in `args` |

Enable the compact profile with `--compact` or the saved preference. Search stays the same. Restart the worker after changing its title, profile, default search limit or expected peer ID. Call `capabilities.define` with `mode` set to `describe`, `read` or `run` for the other operations. Omit `mode` to describe a reference using only `ref`. Explicit `read` mode accepts the same arguments as `capabilities.read`. Explicit `run` mode requires the same write authority as `capabilities.run`.

Use `host.` for the local installation. A write's `target` must match its installation ID. Use a distinct operation ID of 1–128 ASCII letters, digits, underscores or hyphens per intent. Keep it unchanged on a retry. The JSON-RPC request ID only correlates messages. `remote.mcp.heart` requires an enrolled, authenticated peer with an observed state. A saved peer ID alone does not advertise a destination. Ordinary remote tools are unavailable.

## Response budgets and continuation

The worker caps outbound JSON-RPC lines at 8 MiB. To work within a smaller adapter limit, put `maxResponseBytes` in the outer search or read arguments. For compact reads place it alongside `mode`, outside the handler's `args`. It accepts an integer from 1,024 through 8,388,608. Start at 6,144 bytes on a connector with an 8,000-character cutoff and measure the actual connector reply.

The byte count includes the full UTF-8 JSON-RPC envelope, request ID, escaping, both MCP payload representations and the line terminator. The server shortens eligible pages before sending them. If the ID leaves too little room for a tool response, the server replies with a correlated JSON-RPC parameter error, which can exceed the requested tool budget.

| Capability | How to continue |
| --- | --- |
| `capabilities.search` | When a small byte budget splits the ranked window, pass `nextOffset` as `offset` with the same query, limit and budget. A missing or null offset ends the window. |
| `host.catalog.list` | Pass `nextOffset` as `args.offset`. A null offset ends the catalog. |
| `host.file.read` | Add the result's `bytes` to `args.offset` until `eof` is true. UTF-8 pages end at whole characters. |
| `host.log.read` | Pass `nextCursor` as `args.cursor` with the same log path and filters. |

An entry with `detailsOmitted: true` was too large for an individual page. Its identity and revision remain available. Inspect it individually with a larger response budget where supported. An oversized result without a pageable representation produces `RESULT_TOO_LARGE`. Catalog and search offsets are views of the current catalog. Refresh from the beginning after catalog changes.

## Unavailable capabilities

An unavailable peer or missing, disabled or conflicting local capability can return a structured tool error. Read `code`, `ref`, `machine`, `freshness`, `reason` and `nextAction` from `structuredContent`. `machine` is null when the peer is unidentified. A configured peer can be named during a link failure. Without a valid timestamp, `freshness.status` is `unknown` and `observedAt` and `ageMs` are null. A prior observation can be `stale`, with its age measured at the failed call.

## Handler inventory

Prefix the following IDs with `host.` for calls. Always fetch the current schema before writing.

| IDs | Use |
| --- | --- |
| `system.info`, `mcp.heart` | Local OS and resources, or last incident and supervisor observations |
| `file.inspect`, `file.hash` | Metadata or SHA-256 for an absolute path |
| `file.read` | Byte range, default 8,192 bytes, maximum 65,536. Advance by the bytes returned. Use `base64` for raw bytes. |
| `directory.list`, `file.search` | Up to 100 immediate entries, or recursive filename matching with a 4,096-entry scan bound |
| `log.read` | Read complete UTF-8 log lines with optional literal substring and severity filters, bounded scanning and a snapshot cursor. |
| `git.head` | Read HEAD, branch and commit ID from an ordinary local checkout. |
| `catalog.list`, `catalog.branches` | Page through definitions with `offset` and `limit`, or inspect branches by unprefixed `id` |
| `catalog.create`, `catalog.edit` | Bind `id`, `title`, `description` and `handler` to a built-in local handler. Edits also need `expectedRevision`. |
| `catalog.enable`, `catalog.disable`, `catalog.delete` | Require `id` and `expectedRevision`. Disabled entries remain visible to catalog inspection. |
| `catalog.resolve` | Supply `id`, current `expectedRevision` and selected branch revision as `choice`. Check the chosen branch for deletion before resolving. |
| `incident.decide` | Supply current `incidentId`, integer `revision` and `decision` of `hold`, `help` or `release`. Refresh on a stale decision. |
| `job.submit`, `job.status`, `job.cancel` | Submit, inspect and cancel a local queued file hash. See the [job workflow](#local-hash-jobs). |
| `operation.status` | Look up a mutation by `operationId`. The status view omits the original arguments and result payload. |

## Local hash jobs

Use a disposable regular file. Start the worker and initialize the legacy session as shown above. Describe the enabled local hash tool to obtain its current `revision`. The submit and cancel controls use run mode, each with a distinct operation ID. Read status with the returned job ID.

```jsonl
{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"capabilities.describe","arguments":{"ref":"host.file.hash"}}}
{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"capabilities.run","arguments":{"ref":"host.job.submit","target":"Node-A","operationId":"hash-submit-1","args":{"ref":"host.file.hash","expectedRevision":"REPLACE_WITH_HASH_TOOL_REVISION","args":{"path":"C:\\scratch\\fixture.txt"}}}}}
{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.job.status","args":{"jobId":"REPLACE_WITH_JOB_ID"}}}}
{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"capabilities.run","arguments":{"ref":"host.job.cancel","target":"Node-A","operationId":"hash-cancel-1","args":{"jobId":"REPLACE_WITH_JOB_ID"}}}}
```

Substitute the revision, the returned job ID and an absolute path on the worker's filesystem. For compact mode, use `capabilities.define` with explicit `mode` values `describe`, `run` or `read`. For modern MCP, include the per-request `params._meta` shown above. If a local catalog definition already occupies a job control name, search for the built-in control by title and use its discoverable suffixed reference. Descriptions and job status expose the actual references under `controls`.

Submit returns the initial queued status. Poll status for `state`, `progress` and the terminal `result` or `error`. Cancellation of a queued job takes effect immediately. A running job may report `CANCELLING` until its worker exits. If the job finished first, cancel returns the existing terminal status. Retry an interrupted submit or cancel using the same original reference, target, operation ID and arguments. A replay returns the original receipt. Read job status to see current progress. `JOB_QUEUE_FULL` records a refusal because the active-job queue was full. `JOB_STORE_BUSY` records a refusal when contention prevents the job database from beginning its write transaction. After a confirmed refusal, wait for capacity or contention to clear and use a new operation ID for the new attempt. `JOB_CONTROL_BUSY` occurs before a claim, so the same ID can be retried. If the reply was lost or the outcome is uncertain, keep the original ID and follow [write safety](WriteSafety.md).

Jobs run only on the accepting installation. The queued workload is limited to the local read-only file hash handler, including an eligible alias. It rechecks the pinned revision before each attempt, uses at most two concurrent workers and admits at most eight active jobs. A file may be up to 16 GiB. Each attempt has a 120-second deadline, with termination dependent on filesystem I/O returning. See [job states, restart behavior and retention](Jobs.md). If `host.mcp.heart` reports `jobs.state: "blocked"`, see [scheduler recovery](Jobs.md#scheduler-unavailable).

See [native read workflows](NativeReads.md) for local file verification and directory reads.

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
