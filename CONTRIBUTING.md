# Contributing

Start with the [architecture](docs/ARCHITECTURE.md) and [verification guide](docs/TESTING.md). Keep each change focused. Include a regression test for a defect, update affected examples, and identify any unverified Windows or two-host behavior.

1. Work from the public `main` branch in a separate development checkout.
2. Run the [explicit core test suite](docs/TESTING.md#core) and the relevant native checks. Use disposable state, test files and local peers. Do not connect personal accounts.
3. Check `git status --short`, `git diff --cached --check` and the full staged diff. Review all commits in the proposed change for secrets, personal information and generated files.
4. Describe expected and observed behavior, runtime versions, test counts, skips and remaining limitations in the pull request. Replace private paths and identifiers with synthetic examples.

Do not commit executables, downloaded runtimes, environment files, credentials, local state, crash dumps, raw receipts, screenshots of real sessions or test workspaces. Keep generated verification evidence under `refuse/`. Ignore rules do not protect tracked files or earlier commits.

A change to the worker protocol should exercise both profiles. A mutation should cover retries, conflicts and interrupted outcomes. A desktop or service change should include negative checks for missing payloads and invalid identities. Run untrusted contributions only in a suitable separate test environment. No contributor needs access to a maintainer's runner.

For sensitive findings, see [security reporting](SECURITY.md).
