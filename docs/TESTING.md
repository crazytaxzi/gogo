# Build and verification guide

[Overview](../README.md) · [MCP examples](INTERFACES.md) · [Open gates](ROADMAP.md) · [Configuration and recovery](Configuration.md)

Run commands from the repository root. Use a disposable working environment and an ordinary account. These checks build local engineering artifacts under `refuse/`. They do not install a service or enroll a machine.

## Core

The Windows baseline used Node.js 26.13.0 with `node:sqlite` and SQLite FTS5. No npm install or Python interpreter is needed. Run the full suite before relying on an individual test.

```powershell
node --version
$run = Join-Path (Get-Location) "refuse/core-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Path $run | Out-Null
$env:TEMP = $run
$env:TMP = $run
$tests = @(
    'app', 'catalog', 'check', 'config-web', 'console', 'desktop-status', 'enrollment', 'git', 'incidents',
    'job-api', 'jobs',
    'link', 'logs', 'native-reads', 'operations', 'owner-parity', 'peer', 'protocol', 'reconcile', 'settings',
    'toolbox-app', 'toolbox-web', 'tools', 'ui'
) | ForEach-Object { "test/$_.test.mjs" }
node --test $tests
node --test test/operations.test.mjs test/reconcile.test.mjs test/catalog.test.mjs
node --test test/jobs.test.mjs test/job-api.test.mjs
node --test test/native-reads.test.mjs test/logs.test.mjs test/git.test.mjs
```

The tests use local child processes, temporary state, fault injection and loopback listeners. The enrollment and peer suites require Windows PowerShell and CNG to create disposable credentials. On Windows one POSIX permission test is expected to skip. Inspect any other skip, failure or cancellation. A zero exit status on the local suite says nothing about external accounts or real network failover.

[Configuration and recovery](Configuration.md) covers the setup document review, explicit witness binding, and recovery boundaries. For a setup or replay fixture, use a writable local Windows directory with absolute paths. Keep the manually bound witness outside the fixture state directory and retain its latest valid history when restoring fault-injection snapshots. These checks cover ordinary local Windows paths, including spaces. UNC shares, extended-length path forms and deep Windows paths remain outside the recorded qualification.

[Local toolbox](Toolbox.md) describes the index fixture, ranked comparisons and a terminated rebuild. [Native file rehearsal](Rehearsal.md) gives the Windows verifier invocation. The source checkpoint passed on two physical Windows PCs using separate NTFS fixtures with verified cleanup. Run it independently on each target and record the exact source or payload under test.

The [local jobs](Jobs.md) suites exercise worker and scheduler recovery, bounded admission, cancellation, application receipt replay and foreground health reads while hashing. Run them with disposable local files and state. Installed lifecycle and remote job handoff remain separate qualification work.

[Native read workflows](NativeReads.md) exercises the standalone worker through real stdio in both MCP profiles. The regression checks file metadata, hashes, range reconstruction, bounded listing and filename search, and refusal of unsupported inputs. The dedicated log and Git tests use disposable fixtures to check log filters and continuation, and Git HEAD metadata and invalid layouts.

## Windows inventory verification

Use the ordinary service package on a local Windows drive. Run the following command with its absolute executable path. The verifier queries the existing RPC service status, starts disposable stdio workers in both profiles and checks live drive, process and service pages. It never registers a service or sends control commands.

```powershell
node scripts/Verify-Inventory.mjs "$exe"
```

Expect a PASS summary for both profiles. Use a freshly published package in a trusted directory with its own runtime. A source checkout alone reports an unavailable Windows provider.

## Windows desktop

Use Windows x64, the .NET 10 SDK with Windows Desktop support and a compatible Node executable. The verification scripts look for `node.exe` in `Program Files\nodejs` by default. Both build scripts accept `-NodeRuntime` with an absolute path to a different executable. The desktop still requires the .NET 10 Windows Desktop Runtime.

```powershell
.\scripts\Verify-Desktop.ps1 -NodeRuntime (Get-Command node.exe).Source
```

The ordinary desktop build contains 25 files, including the application PDB. The ordinary publish contains 24 files and omits the PDB. Both contain `jobs.mjs` and `job-worker.mjs`. The verifier also checks QA publish refusal, stale no-build reuse, missing-file rejection and six offscreen views. The QA proof directory contains Overview, Activity, Toolbox, Alert, Incident and Settings images. It is private test output. A render pass does not qualify keyboard navigation, display scaling, Narrator or real window close behavior.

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

## Session availability checks

Use PowerShell 7 with .NET 10 for the verification scripts. Compare `payload` in `session.json` against the monitor check's fingerprint. `payload.json` lists relative runtime inputs and SHA-256 digests, excluding debug symbols. This detects mismatched builds but does not verify publisher identity.

[Verify-SessionBridge.ps1](../scripts/Verify-SessionBridge.ps1) requires an authorized Session 0 test host, exactly one signed-in physical console user with an available desktop, and a disposable `Sentionce.Service.exe` built under `refuse/`. It creates temporary, trigger-free tasks for the standard-user checks and removes them in cleanup. It does not install or start a Windows service. From the Session 0 test host with `$exe` set to that build, run both checks.

```powershell
.\scripts\Verify-SessionBridge.ps1 -Executable "$exe"
.\scripts\Verify-SessionBridge.ps1 -Executable "$exe" -CrashRecovery
```

The default run checks waiting, an unavailable input desktop reported by a test client, unsupported frames, timeouts, replay, wrong owner, normal reconnects, monitor restart and cleanup. The optional crash check terminates only the identified disposable presence worker and verifies three replacements followed by a bounded stop. The tests require MCP health and background reads in both connected and waiting states.

The Session 0 monitor, packaged stdio worker and foreground broker are exercised separately. The transient probe starts its child with `--no-jobs` so it cannot acquire the scheduler or consume a job attempt. These checks do not establish a dedicated-account service installation, unattended sign-in restoration, real screen locking, user switching, logout or cold boot.

## Diagnosing failures

| Observation | Next step |
| --- | --- |
| Probe succeeds but `jobs.state` is `blocked` | The worker answered, but its bound scheduling lock is unavailable. Follow [scheduler recovery](Jobs.md#scheduler-unavailable). The transient probe checks the identity of a previously bound file and never takes the scheduler lock. |
| Probe succeeds but reports `SUSPECT` | Inspect which supervisor observations are missing. A transient child cannot certify peer or Internet health. |
| `MACHINE_MISMATCH` | Confirm the intended installation ID. Use a fresh directory for a different ID. Preserve existing state. |
| `MISSING_PAYLOAD` | Build a clean output with all runtime modules. Avoid mixing QA and ordinary outputs. |
| `PEER_UNAVAILABLE` | Verify an authenticated stream is attached in the same application instance. Standalone stdio provides no automatic pairing. |
| `OPERATION_CONFLICT` or an uncertain receipt | Stop and compare the original intent, receipt, stage and target digest. See [recovery](INTERFACES.md#reversible-file-edits). |

## Evidence for this checkpoint

Source regression tests cover discovery across both profiles, structured unavailable diagnostics, toolbox validation and index recovery, and durable replay of verified refusals. Packaged foreground broker and direct stdio replay passed in both MCP profiles at the B05 source checkpoint. Isolated restore tests exercised two cases. A separately retained witness detected an older state tree, and an unavailable enrolled witness blocked effect writes. A coordinated rewind of state and witness remains unsafe without independently retained history. See [write safety](WriteSafety.md).

Windows engineering checks also covered the ordinary desktop output inventory, six offscreen renders, shutdown callbacks, missing payloads and elevation refusal. Windows Service Control Manager, full session restoration, provider, two-host and installed lifecycle qualification remain open. This repository supplies no signed installer.
