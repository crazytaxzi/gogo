# Native read workflows

See the [native contract checklist](NativeContracts.md) for prerequisites, expected results and recovery steps for each handler.

Use the local MCP worker with files and directories the running account can read. Start with a disposable fixture and initialize either [MCP profile](INTERFACES.md#profiles-and-addressing). Describe the tool if you need its active input schema.

## Existing tool names

Check the handler returned by `capabilities.describe` before using a familiar name. An existing owner definition or deletion named `drive.inspect`, `git.head`, `git.status`, `log.read`, `file.find`, `media.inspect`, `network.list`, `docker.list`, `media.jpeg`, `media.wav`, `event.system`, `event.application`, `process.inspect`, `process.stop`, `service.inspect` or `web.status` stays in the catalog during upgrade. To use a new handler under another name, bind it in the [local toolbox](Toolbox.md). On peers with independent definitions for the same name, inspect both histories before resolving the conflict. Selecting a prior deletion keeps the tool unavailable. Upgrade both peers before relying on catalog sync. Mixed versions with different sets of handlers have no compatibility guarantee.

## Check space before writing

Pass an existing absolute directory on the intended filesystem to `host.drive.inspect`. A drive root works too. Use the directory itself when a mount point could change which filesystem holds the destination.

```jsonl
{"jsonrpc":"2.0","id":19,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.drive.inspect","args":{"path":"D:\\scratch"}}}}
```

The result gives filesystem totals in bytes as decimal strings to preserve integer precision. `totalBytes` is capacity, `freeBytes` is reported free space and `availableBytes` is space available to the calling account. Parse these as integers before comparing. Available space can change immediately. The check reserves no space and establishes no write permissions.

Use an existing directory if the tool returns `ENOENT` or `NOT_DIRECTORY`. Check the account and the path on access denial. The tool creates no files and has no rollback step. It only queries the specified path. It does not enumerate volumes.

## Inspect, read and verify a file

Each `host.file.hash` or `host.file.read` call checks file identity, size and timestamps. Separate calls do not share a snapshot. Pause writers or use a stable copy in a trusted directory. Concurrent directory swaps are outside this workflow.

1. Check the absolute path with `host.file.inspect`. Hash the source with `host.file.hash` and retain its `size` and `sha256`.
2. Start `host.file.read` at offset zero with `encoding: "base64"` for byte-exact transfers. Check each page’s `offset` and `size`, decode it separately and confirm the decoded length equals `bytes`. Advance by `bytes` until `eof`. A [response budget](INTERFACES.md#response-budgets-and-continuation) can shorten pages.
3. Hash the reassembled bytes and call `host.file.hash` on the source again. Compare both lengths and both digests with the original. On `FILE_CHANGED`, a mismatch or zero progress before EOF, discard the partial transfer and restart from a stable source.
4. After an authorized transfer, call `host.file.hash` on the receiving worker. If either value differs, preserve the destination and [review the write receipt](WriteSafety.md) before any further write.

For `ENOENT` or `NOT_FILE`, check the path. For `EACCES` or `EPERM`, check the worker account’s permissions. For `UNSAFE_PATH` or `PROTECTED_STATE`, select an ordinary file outside protected state and reserved paths, without symlinks. For UTF-8 text, advance by `bytes` and increase `length` on `RANGE_TOO_SMALL`. Use base64 for `INVALID_UTF8`.

Direct hashes yield between chunks. Each stdio worker still handles requests in order. Two direct hashes can run per process. On `HASH_BUSY`, wait for one to finish. For durable background hashing of files up to 16 GiB, describe `host.file.hash` and run the local `job.submit` control with `ref`, the hash tool’s revision as `expectedRevision` and `args.path`. Retain the returned `jobId` for `job.status` or `job.cancel`.

Use `host.directory.list` for immediate entries and `host.file.search` for case-insensitive filename substring matches below an absolute directory. Check the returned truncation flag before treating the result as complete. Search uses a bounded traversal.

These are local reads. Authorized access under the installed service identity, additional Windows drives, binary mutation and transfers require separate qualification. See [native file rehearsal](Rehearsal.md) for reviewed text edits and recovery.

## Read filtered log lines

Initialize a legacy four-tool session as shown in the [MCP reference](INTERFACES.md#legacy-client), then pass the path of a regular UTF-8 log file.

```jsonl
{"jsonrpc":"2.0","id":21,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.log.read","args":{"path":"C:\\scratch\\events.log","contains":"checkout","severity":"warn","maxBytes":8192,"maxLines":20},"maxResponseBytes":6144}}}
```

`contains` is a case-sensitive literal substring of at most 256 characters. Severity matches a leading level, for example `WARN`, `WARN:` or `[WARN]`. Supported levels are `trace`, `debug`, `info`, `warn`, `error` and `fatal`. `WARNING` is recognized as `warn`. The reader returns matching complete lines and their byte offsets. By default it scans up to 16,384 bytes and 50 lines per call. The respective limits are 65,536 bytes and 200 lines. Check `skippedLongLines` and `incompleteTail` before treating the scan as complete. `eof` can be true while an incomplete tail remains. Line offsets span the original bytes, including the newline.

Continue with the returned `nextCursor` as `cursor` using the same path and filters. A cursor with different filters returns `INVALID_LOG_CURSOR`. A changed log returns `LOG_CHANGED`. Start a new scan to read the new snapshot. A line with `textOmitted` still supplies its byte range, which can be read using `host.file.read`. Treat returned log text as potentially sensitive.

## Inspect a Git checkout's HEAD

Pass the absolute root of an ordinary checkout with a `.git` directory.

```jsonl
{"jsonrpc":"2.0","id":22,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.git.head","args":{"path":"C:\\scratch\\checkout"}}}}
```

The result reports whether HEAD identifies a branch, is detached or refers to an unborn branch. It reports the branch and stored commit ID when available. The object format is inferred from a 40- or 64-digit hexadecimal ID and is null for an unborn branch. The handler reads local HEAD and ref metadata directly. It launches no Git subprocess and makes no repository changes. It does not verify commit objects or report worktree changes. Linked worktrees, bare repositories and reftable storage are outside this workflow. Branch names are limited to 128 UTF-8 bytes, HEAD and loose refs to 1 KiB, and packed refs to 1 MiB.

For compact calls, use `capabilities.define` with explicit `mode: "read"`, keeping the same outer response budget and handler arguments.

## Count changes in a Git checkout

Pass the absolute root of an ordinary local SHA-1 checkout with a `.git` directory. `host.git.status` supports a detached HEAD and a branch with no commits. It uses the Git executable at `/usr/bin/git` on Linux or `C:\Program Files\Git\cmd\git.exe` on Windows. The worker needs read access to the checkout and a writable temporary directory outside it.

```jsonl
{"jsonrpc":"2.0","id":30,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.git.status","args":{"path":"C:\\scratch\\checkout"}}}}
```

A tracked path staged and then edited again plus one new untracked path gives this `structuredContent`.

```json
{"clean":false,"staged":1,"modified":1,"untracked":1,"conflicted":0}
```

`staged` counts index changes. `modified` counts tracked working-tree changes, including unstaged deletions. `untracked` counts individual untracked, unignored paths. `conflicted` counts unresolved paths separately. A path can count once as staged and once as modified. Rename detection is disabled, so a rename is counted as the underlying deletion and addition. `clean` is true when all four counts are zero. Results contain counts only.

The worker runs Git asynchronously against a disposable snapshot and leaves the original checkout untouched. Calls on a single stdio connection still run in order. Repository ignore rules from `.gitignore` and `.git/info/exclude` apply inside the snapshot. Global and system Git rules are excluded. The snapshot defaults to automatic CRLF conversion on Windows and no conversion on Linux unless the local configuration sets `core.autocrlf`. The snapshot is non-atomic. Pause worktree and index changes if you need a stable count.

The handler supports loose objects and a version 2 index. It refuses protected state, reserved `.twin-` paths, links, linked worktrees, submodules, replacement refs, packed objects, alternate object stores and unsupported index extensions. The worker accepts basic `[core]` and `[user]` settings and a limited set of tracking entries. A named remote can specify an unquoted `url` and the standard all-branches `fetch` mapping. A branch can specify a `remote` name and a `merge` ref under `refs/heads/`. The worker discards these entries without contacting a remote or including tracking settings in the snapshot or response. Active hooks, includes, filters, filesystem-monitor settings and `.gitattributes` are outside the supported layout.

Each worker process allows two concurrent status checks. Snapshot traversal and object expansion yield to other work after up to 32 entries or about 8 ms of work when filesystem calls return control. Snapshot creation and Git execution share a 5-second budget. Limits include 4,096 directory entries, 4,096 index entries, 4,096 expanded tree entries, 64 levels of nesting, 255 bytes per path component, 64 KiB of local configuration, 8 MiB per file, 32 MiB of input data and a separate 32 MiB limit on expanded Git objects. The subprocess output limit is 512 KiB. A blocked filesystem call can delay the deadline check.

For `GIT_BUSY`, wait for a status check on the same worker to finish before retrying. For `GIT_UNAVAILABLE`, check the fixed Git path for this platform. For `GIT_REPOSITORY_NOT_FOUND`, check that `path` is the checkout root. For `GIT_LAYOUT_UNSUPPORTED`, use an ordinary local checkout with supported metadata. For `GIT_METADATA_INVALID` or `GIT_STATUS_FAILED`, check the checkout in your usual Git workflow before retrying. For `GIT_METADATA_CHANGED`, retry while the checkout is idle. For `GIT_METADATA_TOO_LARGE` or `GIT_TIMEOUT`, use a smaller checkout.

## Find a literal in a file

Use an absolute path to a regular file. `host.file.find` searches raw bytes, including binary data, for the exact UTF-8 encoding of a case-sensitive `query` (1–256 UTF-16 code units).

```jsonl
{"jsonrpc":"2.0","id":23,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.file.find","args":{"path":"C:\\scratch\\sample.bin","query":"aba","maxBytes":8192,"limit":25},"maxResponseBytes":6144}}}
```

`offsets` lists zero-based byte positions, including overlapping matches. Searching `ababa` for `aba` returns positions 0 and 2. The response omits file contents. Each call checks up to `maxBytes` candidate starting positions (1–65,536, default 16,384), reading ahead to catch matches across the boundary. `limit` caps matches per page (1–100, default 50).

Even if `offsets` is empty, pass `nextCursor` as `args.cursor` until `eof` is true and `nextCursor` is null. Keep the handler, path, query and file unchanged. If the cursor is rejected or the file changes, discard earlier results and restart without a cursor.

## Inspect PNG or GIF dimensions

Pass an absolute path to a local image.

```jsonl
{"jsonrpc":"2.0","id":24,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.media.inspect","args":{"path":"C:\\scratch\\sample.png"}}}}
```

`host.media.inspect` reads up to 33 bytes and returns `format` (`png` or `gif`), `width` and `height` in pixels. It checks PNG IHDR fields and CRC or the GIF version and logical screen dimensions. A valid header alone cannot establish that the image decodes.

For `UNSUPPORTED_MEDIA`, check that the file is PNG or GIF. For `INVALID_MEDIA`, retry with an intact copy.

## Inspect JPEG and WAV headers

Run the local MCP worker on Node.js 24. Use an absolute path to a readable regular file. Path components must be free of symlinks, and paths to protected MCP state or reserved `.twin-` entries are refused.

Read dimensions from an existing JPEG in a standard session.

```jsonl
{"jsonrpc":"2.0","id":25,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.media.jpeg","args":{"path":"C:\\scratch\\photo.jpg"}}}}
```

An 8-bit baseline JPEG that is 640 by 480 pixels produces this `structuredContent`.

```json
{"format":"jpeg","width":640,"height":480,"progressive":false}
```

The reader looks for an 8-bit baseline, extended sequential or progressive frame header (SOF0, SOF1 or SOF2) in the first 256 KiB and checks segment lengths. Only SOF2 sets `progressive` to `true`. The result describes the frame header and leaves image scans unverified.

Read the audio format from an existing PCM WAV in a compact session.

```jsonl
{"jsonrpc":"2.0","id":26,"method":"tools/call","params":{"name":"capabilities.define","arguments":{"mode":"read","ref":"host.media.wav","args":{"path":"C:\\scratch\\tone.wav"}}}}
```

One second of mono 16-bit PCM at 8,000 Hz produces this `structuredContent`.

```json
{"format":"wav","channels":1,"sampleRate":8000,"bitsPerSample":16,"dataBytes":16000}
```

The WAV reader supports little-endian RIFF with PCM format tag `1` at 8, 16, 24 or 32 bits per sample. It checks the declared RIFF and chunk lengths, format fields, sample frame alignment and chunk padding. `dataBytes` is the byte count declared by the data chunk, excluding padding. The reader skips the audio payload and allows up to 256 KiB of header and other metadata.

For `UNSUPPORTED_MEDIA`, check the actual format and codec or use a copy in a supported encoding. For `INVALID_MEDIA`, check for a truncated or malformed file or a header that exceeds the read limit. Retry with an intact copy. For `FILE_CHANGED`, wait for the writer to finish or use a stable copy. For `ENOENT` or access denial, verify the path and the worker account’s read permissions.

## List local network interfaces

Run the local MCP worker on Node.js 24 on the machine whose interface addresses you want to list. `host.network.list` uses `os.networkInterfaces()` and needs no Windows inventory provider or network connection. Each item contains `name`, `address`, `family` (`IPv4` or `IPv6`) and `internal`, the flag reported by Node.js for internal addresses such as loopback. The tool makes no external connections or DNS queries and returns no MAC addresses.

```jsonl
{"jsonrpc":"2.0","id":27,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.network.list","args":{"limit":1},"maxResponseBytes":2048}}}
```

A first page containing a loopback address can look like this when more addresses follow.

```json
{"items":[{"name":"lo","address":"127.0.0.1","family":"IPv4","internal":true}],"nextOffset":1}
```

Rows are sorted in ordinal order by name, address and family, then by `internal`. Optional integer arguments are `offset` (0–1,000,000, default 0) and `limit` (1–100, default 25). Pass `nextOffset` as the next `offset` until it is `null`. A response budget can shorten a page. For `RESULT_TOO_LARGE`, raise `maxResponseBytes` within the [response limits](INTERFACES.md#response-budgets-and-continuation). Each page uses a fresh local snapshot, so interface changes can cause repeats or omissions. Restart at `offset: 0` if the snapshot changes during paging.

## Check the saved HTTPS endpoint

Set the approved `endpoint` through the current installation's owner setup or console. The field is part of `MCP-Startup.json`. `host.web.status` uses that saved value on each read and takes an empty `args` object. The endpoint must be a canonical HTTPS URL of at most 512 characters, with an ASCII DNS name of at most 253 characters and the default port, 443. Direct IP addresses and private or special-use names are refused. URL user information, query strings and fragments are outside the accepted format.

Search shows the handler and its aliases only when the current installation has an eligible saved endpoint. Describe the reference to see `available: false` and `reason: "WEB_NOT_CONFIGURED"` otherwise. These checks read local settings without contacting the endpoint. Settings changes take effect for this handler without a restart.

In a standard session, read the saved endpoint with the following request. In a compact session, use `capabilities.define` with `mode: "read"` and the same `ref` and `args`.

```jsonl
{"jsonrpc":"2.0","id":32,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.web.status","args":{}}}}
```

The read sends one direct, anonymous HTTPS `HEAD` request. It requires eligible public IPv4 DNS answers and pins one validated address for the connection. If any answer is ineligible, the read fails before connecting. It applies standard certificate and hostname verification and requires TLS 1.2 or later. Redirect responses are returned without following them. HTTP statuses such as 401, 403 and 405 are also returned as responses.

The result contains the HTTP `statusCode` (200–599), negotiated `tls` (`TLSv1.2` or `TLSv1.3`) and `elapsedMs` (nonnegative integer milliseconds from DNS lookup through response headers). It contains no endpoint details, headers or body. Interpret the result as transport evidence. Authentication, destination identity and service health require separate checks.

Each check has a five-second deadline including DNS lookup, and the response header limit is 8 KiB. The worker allows two checks at a time. A timed-out DNS lookup can retain its slot until the system resolver finishes. The worker stops after reading the response headers.

| Error | Check |
| --- | --- |
| `WEB_NOT_CONFIGURED` | Review the saved endpoint format and settings on this installation. |
| `WEB_ADDRESS_UNAVAILABLE` | Check that DNS resolves the approved name to eligible public IPv4 addresses. |
| `WEB_BUSY` | Wait for the outstanding checks to finish. |
| `WEB_TIMEOUT` | Check DNS and HTTPS connectivity before retrying. |
| `WEB_REQUEST_FAILED` | Check connection and TLS trust settings for the approved endpoint. |
| `WEB_INVALID_RESPONSE` | Check whether the endpoint can return a valid HTTPS response within the header limit. |

## List local Docker containers

Run the local worker where Docker Engine is accessible to the worker account. `host.docker.list` uses the fixed `\\.\pipe\docker_engine` named pipe on Windows or `/var/run/docker.sock` on Linux. The read includes running and stopped containers visible through that endpoint. Docker command-line contexts and `DOCKER_HOST` have no effect on the connection.

```jsonl
{"jsonrpc":"2.0","id":31,"method":"tools/call","params":{"name":"capabilities.define","arguments":{"mode":"read","ref":"host.docker.list","args":{"limit":1},"maxResponseBytes":2048}}}
```

A page containing a stopped container can look like this in `structuredContent`.

```json
{"items":[{"id":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","name":"demo-worker","state":"exited"}],"nextOffset":null}
```

Rows include the 64-character lowercase hexadecimal container `id`, its primary `name` without the leading slash, and its `state` (`created`, `restarting`, `running`, `removing`, `paused`, `exited` or `dead`). The response omits configuration, command lines and environment variables. Container names may still reveal local workload details.

Rows are sorted by container ID. Optional integer arguments are `offset` (0–1,000,000, default 0) and `limit` (1–100, default 25). Pass `nextOffset` as the next `offset` until it is `null`. A response budget can shorten a page. For `RESULT_TOO_LARGE`, raise `maxResponseBytes` within the [response limits](INTERFACES.md#response-budgets-and-continuation). Each call reads a fresh snapshot, so container creation or removal can shift offsets between calls.

The Engine request has a 5-second deadline. The provider allows up to 4 MiB for the response body and 8 KiB for HTTP headers before paging the result. The endpoint is checked when the tool is read. For `DOCKER_UNAVAILABLE`, check that the worker runs on Windows or Linux and that Engine is listening on the fixed endpoint. For `ACCESS_DENIED`, check the worker account's permissions. On `DOCKER_TIMEOUT`, retry when Engine is responsive. For `DOCKER_INVALID_RESPONSE`, check for an oversized reply or an incompatible Engine response from the fixed endpoint.

## Local Windows inventory

Run the packaged server on the Windows machine you want to inspect. It uses the package’s `runtime/node.exe` and `Sentionce.Service.exe` under the same root as `src/`. These reads work within the current account’s permissions and require no service registration.

| Reference | Fields per item | Order |
| --- | --- | --- |
| `host.drive.list` | `root`, `type` | Drive root |
| `host.process.list` | `pid`, `name` (short name) | Numeric PID |
| `host.service.list` | `name`, `status` | Service name |

Drive results omit `Network`, `Unknown` and `NoRootDirectory` entries. Items that exit or become inaccessible may be missing. The reads expose no command lines, executable paths or service configuration and cannot control processes or services.

To request one drive, use these `tools/call` parameters in the full profile.

```json
{"name":"capabilities.read","arguments":{"ref":"host.drive.list","args":{"limit":1}}}
```

The compact profile uses the same arguments with `mode` set to `read`.

```json
{"name":"capabilities.define","arguments":{"mode":"read","ref":"host.drive.list","args":{"limit":1}}}
```

For example, a machine with two fixed drives might return this first page in `structuredContent`.

```json
{"items":[{"root":"C:\\","type":"Fixed"}],"nextOffset":1}
```

All three reads take optional integer arguments `offset` (0–1,000,000, default 0) and `limit` (1–100, default 25). Pass `nextOffset` as the next `offset` until it is `null`. A response budget can shorten a page. Each call takes a fresh snapshot, so changes between calls can cause repeats or omissions.

Search omits unavailable handlers and their aliases. Describe a known reference to see `available: false` and the reason. Reads return `WINDOWS_REQUIRED` outside Windows or `WINDOWS_PROVIDER_REQUIRED` on Windows when running from source or missing the packaged provider.

## Inspect or stop a local Windows process, or inspect a service

Use the packaged Windows worker described above. To inspect a process, pass a PID from the local process list as an integer from 1 to 2,147,483,647. To inspect a service, pass the exact service key from the local service list. Keep its case and use 1–256 ASCII letters, digits, dots, hyphens or underscores. The tools take one selector each.

For example, inspect PID 1234 in a standard session if it identifies your disposable process.

```jsonl
{"jsonrpc":"2.0","id":33,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.process.inspect","args":{"pid":1234},"maxResponseBytes":2048}}}
```

The process result contains `pid`, `name` (the short process name), `startedUtc` in `yyyy-MM-ddTHH:mm:ss.fffffffZ` form and `workingSetBytes` as a nonnegative decimal string. Preserve all seven fractional-second digits in the timestamp. Use an integer type that preserves precision if you parse the byte count. The result omits executable paths, arguments, environment variables and the owner.

`process.stop` is a write. Use it only for a disposable or operator-owned process after a fresh inspection. Send the exact PID and all seven fractional digits of `startedUtc`, plus the intended local target and a retained operation ID. The Windows provider opens one handle, rejects an exited or different process before termination, terminates the matching handle and waits up to five seconds for exit.

```jsonl
{"jsonrpc":"2.0","id":35,"method":"tools/call","params":{"name":"capabilities.run","arguments":{"ref":"host.process.stop","target":"GamePC","operationId":"stop-owned-1234","args":{"pid":1234,"startedUtc":"2026-12-17T08:00:00.1234567Z"}}}}
```

A successful result repeats `pid` and `startedUtc` and returns `exited: true`. Retrying the same operation ID and arguments replays the settled result, including after a worker restart. `PROCESS_STALE` is a verified pre-termination refusal and leaves the currently identified process running. Re-inspect before using a new operation ID. `PROCESS_NOT_FOUND` means the exact process identity is absent. Any other failed or lost write outcome requires operation-status review before retrying.

In a compact session, use the exact service key shown by the service list.

```jsonl
{"jsonrpc":"2.0","id":34,"method":"tools/call","params":{"name":"capabilities.define","arguments":{"mode":"read","ref":"host.service.inspect","args":{"name":"RpcSs"},"maxResponseBytes":2048}}}
```

The service result contains the exact `name`, Windows `status`, and boolean `canStop` and `canPauseAndContinue` flags. The two inspection tools are read-only and report a point-in-time observation. PIDs can be reused. Compare the process name and start time when checking a later observation. The service flags describe capabilities reported by Windows at the time of the query. Authorization and readiness for a service change require separate verification.

For `PROCESS_STALE`, the requested process identity was not terminated; inspect the PID again before deciding what to do. For `PROCESS_NOT_FOUND`, refresh the process list before selecting a PID again. For `SERVICE_NOT_FOUND`, check the exact service key and its case. For keys over 80 characters, Windows can omit an inaccessible service from enumeration. In that case the same error can mean the worker lacks visibility. For `ACCESS_DENIED`, check what the worker's current account can query. For `INVALID_INPUT`, check the selector and send only the applicable argument. Both reads return one record, so for `RESULT_TOO_LARGE`, raise `maxResponseBytes` within the [response limits](INTERFACES.md#response-budgets-and-continuation). For `INVENTORY_BUSY` or `INVENTORY_TIMEOUT`, retry after other inventory work finishes. Persistent `INVENTORY_FAILED` or `INVENTORY_INVALID_RESPONSE` warrants checking the packaged worker and provider together.

## Read recent Windows events

Use the packaged Windows worker described above. The account running the worker needs permission to read the requested channel. `host.event.system` reads the local System channel and `host.event.application` reads the local Application channel. The reference selects the channel. The only handler arguments are the optional `offset` and `limit` described above.

Read the newest System record in a standard session.

```jsonl
{"jsonrpc":"2.0","id":28,"method":"tools/call","params":{"name":"capabilities.read","arguments":{"ref":"host.event.system","args":{"limit":1},"maxResponseBytes":2048}}}
```

When more System records follow, `structuredContent` can look like this.

```json
{"items":[{"recordId":"87541","eventId":12,"level":4,"timeUtc":"2026-04-03T14:07:51.424Z","provider":"Microsoft-Windows-Kernel-General"}],"nextOffset":1}
```

Read the newest Application record in a compact session.

```jsonl
{"jsonrpc":"2.0","id":29,"method":"tools/call","params":{"name":"capabilities.define","arguments":{"mode":"read","ref":"host.event.application","args":{"limit":1},"maxResponseBytes":2048}}}
```

| Field | Value |
| --- | --- |
| `recordId` | Positive decimal string in the signed 64-bit range, without leading zeros. Keep it as a string or parse it as a `BigInt` to preserve precision. |
| `eventId` | Windows event identifier from 0 to 65,535. |
| `level` | The Windows level byte from 0 to 255, or `null` if absent. |
| `timeUtc` | UTC timestamp in `yyyy-MM-ddTHH:mm:ss.fffZ` format. |
| `provider` | Nonblank provider name of at most 256 UTF-16 code units, with well-formed Unicode and no control characters. |

The result contains only these five fields per event. It excludes event payloads and messages, machine names, SIDs and user data. Provider names and timestamps can still reveal local activity. Review them before sharing results outside the intended audience.

Each call takes a fresh snapshot of up to the newest 1,000 records in that channel, ordered by descending record ID. Follow `nextOffset` in the same channel until it is `null`. A response budget can shorten a page. An empty log, an offset beyond the available rows, or an offset of 1,000 or more yields `{"items":[],"nextOffset":null}`. New records or log maintenance can shift offsets between requests. Restart at `offset: 0` if you need to refresh the view.

Describe the event reference to check package readiness. Use `capabilities.describe` in a standard session or `capabilities.define` with `mode: "describe"` in compact. For `WINDOWS_REQUIRED`, run the read on Windows. For `WINDOWS_PROVIDER_REQUIRED`, run the packaged worker with its bundled runtime and provider together. An `ACCESS_DENIED` result calls for checking the worker account's permissions for that channel.

For `RESULT_TOO_LARGE`, raise `maxResponseBytes` within the [response limits](INTERFACES.md#response-budgets-and-continuation). For `INVENTORY_BUSY` or `INVENTORY_TIMEOUT`, retry when other inventory calls have finished. For persistent `INVENTORY_FAILED` or `INVENTORY_INVALID_RESPONSE`, verify that the worker and provider come from the same package and check that Windows can read the channel under the same account.
