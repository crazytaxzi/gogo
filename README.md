# Sentionce Twin MCP

A local Model Context Protocol worker, searchable tool catalog and Windows Control Center for a two-PC setup. The engine records write receipts, stages reversible edits and tracks incidents. This repository contains the **Revision 6 engineering checkpoint**.

**Release status — source only.** There is no signed installer. Unattended Windows service startup, authenticated public routes and automatic two-PC recovery remain release gates. Use disposable state and a trusted local client. See the [delivery gates](docs/ROADMAP.md) before evaluating deployment.

## First local check

From the repository root, use Node.js with built-in `node:sqlite` and FTS5. The Windows baseline is Node.js 26.13.0. The core uses built-in modules and needs no package installation. Run this in PowerShell as an ordinary user.

```powershell
node --version
$state = Join-Path ([IO.Path]::GetTempPath()) ("twin-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $state | Out-Null
node src/check.mjs --machine Node-A --state "$state"
```

Look for `"ok":true` and `"scope":"transient-stdio"`. An initial `SUSPECT` incident can coexist with a successful worker check because the supervisor has not confirmed connectivity. The check creates disposable SQLite state. Choose a stable installation ID and use it every time you open that state directory. This probe checks local stdio. A result with `"ok":true` and `jobs.state` set to `blocked` means the worker responds but cannot schedule jobs. See [scheduler recovery](docs/Jobs.md#scheduler-unavailable).

On a POSIX development host, use a private temporary directory with the same installation ID.

```sh
state="$(mktemp -d)" || exit 1
node src/check.mjs --machine Node-A --state "$state"
```

## Try the console

Reuse the PowerShell `$state` above after the probe finishes.

```powershell
node src/console.mjs --machine Node-A --state "$state"
```

Open the printed loopback URL privately. Its fragment contains a session secret. Inspect activity and catalog entries, then stop the process with Ctrl+C. Keep the state and its write history private.

Open **Settings** to edit names, placement, connection defaults or recovery steps. In the browser, choose **Review edits** and then **Apply reviewed settings**. To undo a change, choose **Review last good settings** and check the previous profile before applying it. If another console saves first, copy the edits you want to keep, cancel the stale draft and reapply them to the current profile.

Names and placement update after saving. Refresh another open console to see those changes. The names and position are local preferences. Routing IDs, incident holds, pending targets and receipts stay with the installation. The overview shows the age of the local snapshot and the most recent service observation.

Restart the connection from your MCP client to use the new server title, search limit, compact interface or expected peer ID. If your client keeps the MCP process running between connections, stop and start that process. The expected peer ID restricts which enrolled installation can connect. The peer adapter authenticates both installations before exchanging heartbeats or catalog changes. Physical pairing and reconnect still need qualification. The browser's density selector adjusts the current view.

To connect an MCP client, launch the following command as its stdio child with the absolute path to the state directory. Add `--compact` for the two-tool profile.

```powershell
node src/main.mjs --machine Node-A --state "$state"
```

The worker waits for input. Both MCP profiles expose the same discovery and diagnostics, including a reason, observation freshness and a next action for unavailable calls. See the [message sequence and tool inventory](docs/INTERFACES.md) for a read-only example.

## Configuration and recovery

Setup and both consoles use the same versioned configuration. Recovery changes require explicit review. An open incident keeps its original procedure. [Configuration and recovery](docs/Configuration.md) explains setup, validation and portable import and export. Exports omit credentials, provider references and the endpoint.

Each installation records writes in a separate SQLite file called a witness. **Retain the latest witness independently of any data snapshot you may restore.** Rolling back both histories together can conceal a completed write. See [Write safety](docs/WriteSafety.md) before restoring retained state.

For disposable examples, stop all processes using the state directory. Remove only that test directory and its matching sibling file `<state-directory>.write-witness.sqlite`. Preserve the witness for every installation you intend to keep.

## What works here

| Component | Current boundary |
| --- | --- |
| Catalog | Local SQLite WAL, rebuildable full-text search, revision-aware editing and testing, comment-based enablement and conflict resolution |
| File operations | Metadata, byte ranges, hashes, directory search, native staged-file rehearsal, rollback and interrupted move recovery |
| Local jobs | Persistent, bounded SHA-256 jobs with progress, cancellation and restart recovery on the accepting installation |
| Continuity | Local receipts, retry conflict detection and consistency checks. An entire-machine rollback still requires independent evidence. |
| Incident handling | Local observations, durable operator decisions and a queued outcome journal. Independent automated repair remains a release requirement. |
| Windows | Native WPF desktop, packaged Node worker and same-identity broker. The native build requires the .NET 10 SDK and Windows Desktop Runtime. |
| Peer link | Enrolled identities, authenticated heartbeat and catalog exchange over an ordered stream in tests. Physical pairing and ordinary remote work remain open. |

## Find your way around

- [Architecture and state](docs/ARCHITECTURE.md) explains process lifetimes, trust boundaries and storage.
- [MCP reference](docs/INTERFACES.md) covers both profiles, request examples, handler inputs and file recovery.
- [Local jobs](docs/Jobs.md) explains the queue, cancellation and restart limits. Try the [job RPC examples](docs/INTERFACES.md#local-hash-jobs) with a disposable file.
- [Local toolbox](docs/Toolbox.md) covers the catalog editor, comment-based enablement and index rebuild checks.
- [Native read workflows](docs/NativeReads.md) covers verified file ranges, filename search, filtered logs and Git HEAD inspection.
- [Native file rehearsal](docs/Rehearsal.md) covers file staging, recovery and live effects.
- [Build and verification](docs/TESTING.md) covers explicit test commands, Windows builds, replay checks and troubleshooting.
- [Offline Windows engineering build](build/OfflinePackage.md) describes the reviewed inputs and checks for an unsigned, file-only MSI. It does not install or register a working service.
- [Remaining work](docs/ROADMAP.md) lists the remaining work and acceptance checks.
- [Contributing](CONTRIBUTING.md) and [security](SECURITY.md) cover change review and responsible reporting.

The engine lives in [src](src), with local regression tests in [test](test). The [desktop](desktop) and [service](service) share [runtime packaging rules](build/Runtime.targets). The [verification scripts](scripts) keep generated evidence in the ignored `refuse/` directory.
