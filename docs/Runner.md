# R6 Windows verification

Use a disposable private checkout on GamePC to prove the verifier before requesting publication approval. The approved workflow is intended for sanitized `main` in the public `crazytaxzi/gogo` repository.

## Offline proof

1. Use a clean, disposable Windows x64 checkout with PowerShell 7, Windows PowerShell for the Windows peer tests, Git, Node 24.24 or later in the Node 24 line (or Node 26.13.0), and the .NET 10 SDK and runtime. Use the full SHA of the reviewed commit that contains the verifier. Ensure the checkout has the service project, the cleared `desktop/NuGet.Config`, and the replay verifier.
2. Run from the checkout root. Substitute the reviewed SHA for the placeholder.

   ```powershell
   pwsh -NoProfile -File ./scripts/Verify-Runner.ps1 -ExpectedCommit '<reviewed 40-character commit SHA>'
   ```

3. Check the exit code and the JSON status lines. A passing test gate requires a zero exit code, at least one pass, zero failures, and zero cancellations. It reports skips and test file names. The private workspace tests run when present. Packaged inventory runs when its tracked verifier is present. Packaged stdio replay and the final clean tracked-tree check are required.

The verifier captures child output privately and reports only stage status and the test summary. It checks Node SQLite with FTS, builds a framework-dependent service package with local SDK inputs and no NuGet feeds, and runs the inventory and stdio replay checks against that package. Subprocesses inherit a limited local-tool environment. Tests receive `A04_TEST_ROOT` inside the checkout and run with up to four concurrent test files. The verifier removes its own `refuse/a04-*` directory, including the disposable package and the copied verifiers' scratch. The inventory checks perform the expected local, read-only Windows queries using the current account. The workflow does no installation, elevation, activation, deployment, or runner configuration.

## Running the public workflow

1. Publish only the reviewed, sanitized workflow and supporting files through the approved release process. Confirm the workflow is on the repository's default branch and the exact `main` commit to verify contains the checked-in verifier.
2. Confirm the Windows x64 runner with label `gogo-gamepc` is online and idle, has the tools above, supports the pinned checkout action, and can use its dedicated Actions checkout directory. Checkout requires normal Actions access to GitHub. The build uses the installed SDK, Node, and the repository's cleared NuGet configuration.
3. Run as `crazytaxzi` using either route.
   - For a manual run, select **Actions → R6 Windows verification → Run workflow**, choose **main**, and dispatch with no inputs.
   - To run on publication, make an ordinary push to **main** whose head commit message ends with `[r6-verify]`. Force pushes and branch deletions cannot run the job.

   Both routes require GitHub to identify `crazytaxzi` as the original and triggering actor, including on re-runs. Job concurrency permits one active verification at a time.

4. Confirm the Actions job succeeds and the final runner status is `PASS`. Investigate failures in a private disposable checkout using the reported stage and code.

**Public self-hosted runner exposure.** A self-hosted runner executes repository code with the runner account's access. The restrictions in this workflow apply only to this workflow. Before making GamePC available to the public repository, confirm that other workflows and untrusted refs cannot target the runner, and that the runner's checkout and account expose no private data or credentials to repository jobs. The workflow uses manual dispatch and the guarded push route. GitHub's manual workflow picker and the runner label alone provide no isolation.
