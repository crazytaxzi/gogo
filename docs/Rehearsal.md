# Native file rehearsal

Run the verifier separately on each Windows PC using the trusted source or packaged worker and its supported Node runtime. Use an existing private, local NTFS scratch directory with space for a fresh worker state and small synthetic files. In PowerShell, for example:

```powershell
node.exe C:\twin\scripts\Verify-Rehearsal.mjs --main C:\twin\src\main.mjs --scratch C:\qa --machine pc-a
```

Use the second PC's own machine ID on that PC. Record each exit code and JSON report with the corresponding release and physical PC. The machine field repeats the supplied ID. The mainHash field fingerprints the entry point only.

The verifier starts a fresh local stdio worker and stages a small text edit. It reads the target and both working copies independently, compares SHA-256 digests and checks the first changed line. It exercises three automatic guards by supplying a different machine, a different path with identical bytes, and an intervening edit. It then applies the reviewed change, checks the resulting bytes, rolls it back, checks the restored bytes and discards the stage.

For the recovery check, the verifier reproduces the missing-target state by moving its own fixture into the stage. Recovery must refuse an existing target with `EEXIST`. When the target is missing, recovery must restore the original digest and retain the displaced file. Discard must then return `UNSAFE_STAGE`. In a real incident preserve that stage for review. For an uncertain operation, retain its operation ID and consult [WriteSafety.md](WriteSafety.md) before retrying.

The source checkpoint passed on two physical Windows PCs using separate disposable NTFS fixtures. The verifier closes the worker and removes its own temporary tree, including the synthetic recovery evidence. A failed assertion, unconfirmed shutdown or cleanup error gives a failing exit code. This exercise simulates the filesystem state during an interruption. Power loss, service restart, Windows ACL preservation and concurrent external writers require separate evidence.

## Execution and live effects

The worker runs trusted package code with the caller's permissions. Staged scripts are compared as file data. Native rehearsal checks the file transaction. Executing a script for evaluation requires a separately verified boundary for host, credential and network access.

Process and service changes, outbound transfers, browser submissions and application commands take effect when their providers execute them. Report them as live-only unless that specific provider has a verified isolated run. A file rollback restores reviewed bytes at the bound path. It cannot undo a message already sent or a process already started.
