# Native read workflows

Use the local MCP worker with files and directories the running account can read. Start with a disposable fixture and initialize either [MCP profile](INTERFACES.md#profiles-and-addressing). Describe the tool if you need its active input schema.

## Existing tool names

Check the handler returned by `capabilities.describe` before using a familiar name. An existing owner definition or deletion named `git.head` or `log.read` stays in the catalog during upgrade. To use a new handler under another name, bind it in the [local toolbox](Toolbox.md). On peers with independent definitions for the same name, inspect both histories before resolving the conflict. Selecting a prior deletion keeps the tool unavailable. Upgrade both peers before relying on catalog sync. Mixed versions with different sets of handlers have no compatibility guarantee.

## Inspect, read and verify a file

1. Read `host.file.inspect` with an absolute `path` to check the file kind, size and modification time. Read `host.file.hash` for its SHA-256 digest.
2. Read `host.file.read` with the same path. Use `encoding: "base64"` for binary data. For UTF-8 and binary reads, advance `offset` by the returned byte count and stop at EOF. For binary, decode each page before concatenating its bytes.
3. Compare the reconstructed file's digest with the expected SHA-256. Keep the source unchanged while paging. For a client response limit, use `maxResponseBytes` in the outer read arguments. See [response budgets](INTERFACES.md#response-budgets-and-continuation).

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
