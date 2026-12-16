# Sentionce Twin MCP

A local Model Context Protocol worker, searchable tool catalog and Windows Control Center for a two-PC setup. The engine records write receipts, stages reversible edits and tracks incidents. This repository contains the **Revision 6 engineering checkpoint**.

**Release status — source only.** There is no installer, boot service setup, public endpoint or automatic two-PC failover. Use disposable state and a trusted local client. See the [delivery gates](docs/ROADMAP.md) before evaluating deployment.

## First local check

From the repository root, use Node.js with built-in `node:sqlite` and FTS5. The Windows baseline is Node.js 26.13.0. The core uses built-in modules and needs no package installation. Run this in PowerShell as an ordinary user.

```powershell
node --version
$state = Join-Path ([IO.Path]::GetTempPath()) ("twin-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $state | Out-Null
node src/check.mjs --machine GamePC --state "$state"
```

Look for `"ok":true` and `"scope":"transient-stdio"`. An initial `SUSPECT` incident can coexist with a successful worker check because the supervisor has not confirmed connectivity. The check creates disposable SQLite state. The machine name selects a role. It does not contact another PC.

On a POSIX development host, use a private temporary directory with the same role.

```sh
state="$(mktemp -d)" || exit 1
node src/check.mjs --machine GamePC --state "$state"
```

## Try the console

Reuse the PowerShell `$state` above after the probe finishes.

```powershell
node src/console.mjs --machine GamePC --state "$state"
```

Open the printed loopback URL privately. Its fragment contains a session secret. Inspect activity and catalog entries, then stop the process with Ctrl+C. Keep the state private and remove only your disposable directory after all processes using it exit.

To connect an MCP client, launch the following command as its stdio child with the absolute path to the state directory. Add `--compact` for the two-tool profile.

```powershell
node src/main.mjs --machine GamePC --state "$state"
```

The worker waits for input. See the [message sequence and tool inventory](docs/INTERFACES.md) for a complete read-only example.

## What works here

| Component | Current boundary |
| --- | --- |
| Catalog | SQLite full-text search, revisions, enablement, local handler bindings and conflict resolution |
| File operations | Metadata, byte ranges, hashes, directory search, staged edits, rollback and interrupted move recovery |
| Continuity | Local receipts, retry conflict detection and consistency checks. An entire-machine rollback still requires independent evidence. |
| Incident handling | Local observations, decisions and pending events. External delivery and automatic repair remain open. |
| Windows | Native WPF desktop, packaged Node worker and same-identity broker. The native build requires the .NET 10 SDK and Windows Desktop Runtime. |
| Peer link | Heartbeat and catalog exchange over a supplied stream in tests. Physical pairing and ordinary remote work remain open. |

## Find your way around

- [Architecture and state](docs/ARCHITECTURE.md) explains process lifetimes, trust boundaries and storage.
- [MCP reference](docs/INTERFACES.md) covers both profiles, request examples, handler inputs and file recovery.
- [Build and verification](docs/TESTING.md) explains `node --test`, Windows builds, replay checks and troubleshooting.
- [Remaining work](docs/ROADMAP.md) separates local behavior from the release requirements.
- [Contributing](CONTRIBUTING.md) and [security](SECURITY.md) cover change review and responsible reporting.

The engine lives in [src](src), with local regression tests in [test](test). The [desktop](desktop) and [service](service) share [runtime packaging rules](build/Runtime.targets). The [verification scripts](scripts) keep generated evidence in the ignored `refuse/` directory.
