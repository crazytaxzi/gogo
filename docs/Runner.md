# R6 Windows verification

Use a disposable private checkout on GamePC to prove the verifier before requesting publication approval. The approved workflow is intended for sanitized `main` in the public `crazytaxzi/gogo` repository.

## Offline proof

1. Use a clean, disposable Windows x64 checkout with PowerShell 7, Windows PowerShell for the Windows peer tests, Git, Node 24.24 or later in the Node 24 line (or Node 26.13.0), and the .NET 10 SDK and runtime. Use the full SHA of the reviewed commit that contains the verifier. Ensure the checkout has the service project, the cleared `desktop/NuGet.Config`, and the tracked native contract, inventory, replay and transfer scripts.
2. Run from the checkout root. Substitute the reviewed SHA for the placeholder.

   ```powershell
   pwsh -NoProfile -File ./scripts/Verify-Runner.ps1 -ExpectedCommit '<reviewed 40-character commit SHA>'
   ```

3. Check the exit code and the JSON status lines. A passing test gate requires a zero exit code, at least one pass, zero failures, and zero cancellations. It reports skips and test file names. The private workspace tests run when present. The `packaged-inventory`, `packaged-replay` and `packaged-transfer` stages and the final clean tracked-tree check are required.

The verifier captures child output privately and reports only stage status and the test summary. It checks Node SQLite with FTS, builds a framework-dependent service package with local SDK inputs and no NuGet feeds, and runs the inventory, stdio replay and transfer checks against that package. Subprocesses inherit a limited local-tool environment. Tests receive `A04_TEST_ROOT` inside the checkout and run with up to four concurrent test files. The verifier removes its own `refuse/a04-*` directory, including the disposable package and the copied verifiers' scratch. The inventory checks perform the expected local Windows reads and stop only their own disposable child using the current account. The workflow does no installation, elevation, activation, deployment, or runner configuration.

The product test stage fault-injects web and Docker provider outages before worker modules load. It holds a provider request pending while an unrelated local provider completes in standard and compact profiles, then requires the failed provider to settle without an implicit retry and accept a later healthy fixture response. These source fixtures never contact a live endpoint or Docker Engine. They are not a substitute for installed-service or physical real-provider outage qualification.

### Packaged native contracts and Windows inventory

The runner requires the tracked `scripts/Verify-Inventory.mjs` and its sibling `scripts/NativeContracts.mjs`. The packaged worker's catalog is paged in both MCP profiles. The verifier compares each native description's schema and mode with the pins and checks the catalog's handler enum for missing or extra names. It also runs the local Windows drive, process, service and event inventory probes under the current account, including response-budget checks. In each profile it queries detail for its own disposable Node worker PID and the existing `RpcSs` service, checks missing targets and invalid selectors, then proves stale process identity is refused before stopping a separate disposable child. It replays the stop receipt in the same session and after restarting the worker on the same state.

To check an existing Windows package from the checkout root, pass the executable as an absolute path on a local drive.

```powershell
node ./scripts/Verify-Inventory.mjs 'C:\path\to\package\Sentionce.Service.exe'
```

The verifier reports `nativeContracts: 34` and `processStop: true` for each profile in its JSON summary. The required stage covers the pinned metadata for all 34 native handlers, the inventory reads and the disposable process-stop workflow. It observes point-in-time process and service detail under the runner account. Installed-service identity, controls over non-fixture processes, service controls and release qualification have separate requirements in the [native contract checklist](NativeContracts.md).

### Packaged transfer

The runner invokes the tracked `scripts/Verify-Transfer.mjs` after packaged replay. It requires both a zero exit code and the marker `{"stage":"packaged-transfer","status":"PASS"}`. To check an existing package from the checkout root on Windows, pass the absolute path to its executable.

```powershell
node ./scripts/Verify-Transfer.mjs 'C:\path\to\package\Sentionce.Service.exe'
```

The verifier checks that the service executable and its adjacent `runtime/node.exe` are Windows PE images. It starts the adjacent `src/main.mjs` with the packaged Node runtime over stdio and exercises both MCP profiles across worker restarts. The staged replacement check uses two isolated workers with distinct machine IDs. It verifies resumed source reads, the reconstructed digest, replay after lost stage and apply replies, rollback, discard and late retries. A standalone run uses a private `refuse/transfer-*` directory relative to the checkout and removes it afterward.

The multipart checks create and verify two parts across worker profiles. One check stages a large replacement at an existing destination, leaves the stage reply unread, confirms the destination and parts are unchanged, removes the parts after the worker exits, and replays the settled stage after restart before apply, rollback and discard. The creation check assembles the same form of verified parts at an absent destination. It leaves the assembly reply unread, confirms the parts are unchanged, and removes the disposable parts after the worker exits. After another restart it verifies the durable receipts and assembled digest, then confirms replay preserves a later edit or deletion of the destination. These checks cover disposable packaged stdio. Installed-service and physical-peer transfers require separate verification. See [Assemble a new binary file from verified parts](WriteSafety.md#assemble-a-new-binary-file-from-verified-parts) for the local creation workflow and its limits.

## Running the public workflow

1. Publish only the reviewed, sanitized workflow and supporting files through the approved release process. Confirm the workflow is on the repository's default branch and the exact `main` commit to verify contains the checked-in verifier.
2. Confirm the Windows x64 runner with label `gogo-gamepc` is online and idle, has the tools above, supports the pinned checkout action, and can use its dedicated Actions checkout directory. Checkout requires normal Actions access to GitHub. The build uses the installed SDK, Node, and the repository's cleared NuGet configuration.
3. Run as `crazytaxzi` using either route.
   - For a manual run, select **Actions → R6 Windows verification → Run workflow**, choose **main**, and dispatch with no inputs.
   - To run on publication, make an ordinary push to **main** whose head commit message ends with `[r6-verify]`. Force pushes and branch deletions cannot run the job.

   Both routes require GitHub to identify `crazytaxzi` as the original and triggering actor, including on re-runs. Job concurrency permits one active verification at a time.

4. Confirm the Actions job succeeds and the final runner status is `PASS`. Investigate failures in a private disposable checkout using the reported stage and code.

**Public self-hosted runner exposure.** A self-hosted runner executes repository code with the runner account's access. The restrictions in this workflow apply only to this workflow. Before making GamePC available to the public repository, confirm that other workflows and untrusted refs cannot target the runner, and that the runner's checkout and account expose no private data or credentials to repository jobs. The workflow uses manual dispatch and the guarded push route. GitHub's manual workflow picker and the runner label alone provide no isolation.


### Packaged peer transfer

The runner starts two disposable Node workers with the package's runtime and modules. Use `node scripts/Verify-Peer-Transfer.mjs --source` for a source check or supply the absolute path to the package's Sentionce.Service.exe instead of `--source`. The runner requires exit code zero and the exact marker `{"stage":"packaged-peer-transfer","status":"PASS"}`.

Each pair communicates over a local byte stream. Synthetic identities and a private fixture provider isolate the test from operator data. The verifier interrupts delivery after a flushed append, after commit intent, after creating the destination, before returning the result, and before acknowledging the result. Both workers restart. Each case checks the chunk count, receipt digest, file contents, stable destination identity when present, final link count and temporary-file cleanup.

The fixture has no network connection and cannot resolve a requested file path. It does not certify the Windows namespace lease, installed service, mutual TLS transport, or physical failover. The separate enrollment tests exercise mutual TLS.
