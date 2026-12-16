# Sentionce Twin MCP

A local Model Context Protocol worker, searchable tool catalog and Windows Control Center for a two-PC setup. The engine records write receipts, stages reversible edits and tracks incidents. This repository contains the **Revision 6 engineering checkpoint**.

**Release status — source only.** The remaining release gates include a qualified installer, unattended Windows service startup, authenticated public routes and automatic two-PC recovery. Use disposable state and a trusted local client. See the [delivery gates](docs/ROADMAP.md) before evaluating deployment.

## First local check

From the repository root, use Node.js with built-in `node:sqlite` and FTS5. The Windows baseline is Node.js 26.13.0. The core uses built-in modules and needs no package installation. Run this in PowerShell as an ordinary user.

```powershell
node --version
$state = Join-Path ([IO.Path]::GetTempPath()) ("twin-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $state | Out-Null
node src/check.mjs --machine Node-A --state "$state"
```

Look for `"ok":true` and `"scope":"transient-stdio"`. An initial `SUSPECT` incident can coexist with a successful worker check because the supervisor has not confirmed connectivity. The check creates disposable SQLite state. Choose a stable installation ID and use it every time you open that state directory. This probe runs locally.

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

Open the printed loopback URL privately. Its fragment contains a session secret. Inspect activity and catalog entries, then stop the process with Ctrl+C. Keep the state private and remove only your disposable directory after all processes using it exit.

Open **Settings** in either the native or browser Control Center. Edit the display names and placement for this installation, use **Preview** to check your draft, and select **Save settings** to apply it. **Cancel edits** reloads the latest saved values. **Load previous values** loads the last saved profile into the form for review. Select **Save settings** to restore it. If another console saves first, copy any edits you want to keep, cancel the stale draft, and apply your changes to the latest values.

Names and placement update after saving. Refresh another open console to see those changes. The names and position are local preferences. Routing IDs, incident holds, pending targets and receipts stay with the installation. The overview shows the age of the local snapshot and the most recent service observation.

Restart the connection from your MCP client to use the new server title, search limit, compact interface or expected peer ID. If your client keeps the MCP process running between connections, stop and start that process. The expected peer ID restricts which enrolled installation can connect. The peer adapter authenticates both installations before exchanging heartbeats or catalog changes. Physical pairing and reconnect still need qualification. The browser's density selector adjusts the current view.

To connect an MCP client, launch the following command as its stdio child with the absolute path to the state directory. Add `--compact` for the two-tool profile.

```powershell
node src/main.mjs --machine Node-A --state "$state"
```

The worker waits for input. See the [message sequence and tool inventory](docs/INTERFACES.md) for a complete read-only example.

## What works here

| Component | Current boundary |
| --- | --- |
| Catalog | SQLite full-text search, revisions, enablement, local handler bindings and conflict resolution |
| File operations | Metadata, byte ranges, hashes, directory search, staged edits, rollback and interrupted move recovery |
| Continuity | Local receipts, retry conflict detection and consistency checks. An entire-machine rollback still requires independent evidence. |
| Incident handling | Local observations, durable operator decisions and a queued outcome journal. Independent automated repair remains a release requirement. |
| Windows | Native WPF desktop, packaged Node worker and same-identity broker. The native build requires the .NET 10 SDK and Windows Desktop Runtime. |
| Peer link | Enrolled identities, authenticated heartbeat and catalog exchange over an ordered stream in tests. Physical pairing and ordinary remote work remain open. |

## Find your way around

- [Architecture and state](docs/ARCHITECTURE.md) explains process lifetimes, trust boundaries and storage.
- [MCP reference](docs/INTERFACES.md) covers both profiles, request examples, handler inputs and file recovery.
- [Build and verification](docs/TESTING.md) covers explicit test commands, Windows builds, replay checks and troubleshooting.
- [Remaining work](docs/ROADMAP.md) lists the remaining work and acceptance checks.
- [Contributing](CONTRIBUTING.md) and [security](SECURITY.md) cover change review and responsible reporting.

The engine lives in [src](src), with local regression tests in [test](test). The [desktop](desktop) and [service](service) share [runtime packaging rules](build/Runtime.targets). The [verification scripts](scripts) keep generated evidence in the ignored `refuse/` directory.
