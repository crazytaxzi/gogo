# Build and verification guide

[Overview](../README.md) · [MCP examples](INTERFACES.md) · [Open gates](ROADMAP.md)

Run commands from the repository root. Use a disposable working environment and an ordinary account. These checks build local engineering artifacts under `refuse/`. They do not install a service or enroll a machine.

## Core

The Windows baseline used Node.js 26.13.0 with `node:sqlite` and SQLite FTS5. No npm install or Python interpreter is needed. Run the full suite before relying on an individual test.

```powershell
node --version
node --test
node --test test/operations.test.mjs test/catalog.test.mjs
```

The tests use local child processes, temporary state, fault injection and loopback listeners. On Windows one POSIX permission test is expected to skip. Inspect any other skip, failure or cancellation. A zero exit status on the local suite says nothing about external accounts or real network failover.

## Windows desktop

Use Windows x64, the .NET 10 SDK with Windows Desktop support and a compatible Node executable. The verification scripts look for `node.exe` in `Program Files\nodejs` by default. Both build scripts accept `-NodeRuntime` with an absolute path to a different executable. The desktop still requires the .NET 10 Windows Desktop Runtime.

```powershell
.\scripts\Verify-Desktop.ps1 -NodeRuntime (Get-Command node.exe).Source
```

Check for the ordinary output inventory, rejected QA publishing, rejected stale no-build reuse, missing-file rejection and five offscreen views. The QA proof directory contains Overview, Activity, Toolbox, Alert and Incident images. It is private test output. A render pass does not qualify keyboard navigation, display scaling, Narrator or real window close behavior.

## Foreground broker and receipts

From a **non-elevated** PowerShell session, build the broker and capture the executable path it prints. Use a fresh shell so a failed build cannot leave a stale path selected.

```powershell
$ErrorActionPreference = 'Stop'
$report = @(& .\scripts\Verify-Service.ps1 -NodeRuntime (Get-Command node.exe).Source)
$report
$line = @($report | Where-Object { $_ -like 'Executable *' })
if ($line.Count -ne 1 -or $report -notcontains 'PASS service foreground lifecycle') {
    throw 'Foreground verification did not complete'
}
$exe = $line[0].Substring('Executable '.Length)
node scripts/Verify-Replay.mjs "$exe"
if ($LASTEXITCODE -ne 0) { throw 'Pipe replay failed' }
node scripts/Verify-Replay.mjs "$exe" --stdio
if ($LASTEXITCODE -ne 0) { throw 'Worker replay failed' }
```

The first replay uses the broker pipe. The second talks to the packaged worker directly. Check both profiles, receipt replay after restart, conflicting arguments, rollback, late replay after rollback and zero remaining stages.

For a recorded interactive check, keep the same `$exe` under the repository's `refuse/` directory. Use the signed-in standard user's desktop session. The wrapper requires its output directory to exist before launch.

```powershell
$runId = [guid]::NewGuid().ToString('N')
$run = New-Item -ItemType Directory -Path "refuse\user-$runId"
.\scripts\Verify-UserSession.ps1 -Executable "$exe" -RunId $runId
Get-Content (Join-Path $run.FullName 'session.json') -Raw | ConvertFrom-Json
```

Confirm `ok` is true, `step` is `complete`, the session is interactive and neither the administrator nor SYSTEM flag is set. Keep receipts and logs local.

On already elevated build infrastructure, `.\scripts\Verify-Service.ps1 -ExpectElevationRefusal` is a separate negative check. Expect `UNSAFE_IDENTITY` with no state written. Do not count that as a foreground, desktop session, service registration or boot test.

## Diagnosing failures

| Observation | Next step |
| --- | --- |
| Probe succeeds but reports `SUSPECT` | Inspect which supervisor observations are missing. A transient child cannot certify peer or Internet health. |
| `MACHINE_MISMATCH` | Confirm the intended role. Use a fresh directory for a different test role. Preserve existing state. |
| `MISSING_PAYLOAD` | Build a clean output with all runtime modules. Avoid mixing QA and ordinary outputs. |
| `PEER_UNAVAILABLE` | Verify an authenticated stream is attached in the same application instance. Standalone stdio provides no automatic pairing. |
| `OPERATION_CONFLICT` or an uncertain receipt | Stop and compare the original intent, receipt, stage and target digest. See [recovery](INTERFACES.md#reversible-file-edits). |

## Evidence for this checkpoint

Prior Windows engineering checks recorded a 20-file ordinary desktop output, five offscreen renders, shutdown callback results for normal stop, fault and timeout, rejection of missing payloads and elevated execution, and packaged stdio replay in both profiles. These are individual component checks. Live user-session, Windows Service Control Manager, provider, two-host and installation qualification remain open.
