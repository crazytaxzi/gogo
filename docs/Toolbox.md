# Local toolbox

Each twin keeps its own catalog SQLite database in its local state directory. The database uses WAL. Committed revisions, branch links, deletion records and catalog write receipts are durable. Discovery uses an FTS5 index derived from the enabled, nonconflicting definitions with a locally registered handler. The worker reconstructs the index in one transaction at startup. The application exchanges committed history over the authenticated peer link.

## Edit and test a tool

1. Open the local Toolbox. Choose a definition by its tool ID. Inspect its current state, earlier revisions, input schema and conflict branches. Edits require the current revision. Reopen the definition to review changes if the revision has advanced.
2. For a new definition, enter its ID, title and description, choose a registered handler and add tags if needed. For an edit, compare the draft to the current revision before saving. The selected handler supplies the input schema.
3. Test an enabled, read-only definition with its expected revision and sample JSON arguments. The test calls the registered read handler with the ordinary input and local state protections. Write handlers require their normal operation workflow.
4. Use Delete to remove the definition. The deletion remains in history and prevents a stale copy from reviving the tool. For a quarantined conflict, inspect the current branches and resolve it by choosing a branch.

## Disable and restore by comment

Export the editable toolbox manifest. It contains one JSON definition per line in tool ID order. To disable a tool, add `# ` before its JSON line. To re-enable it, remove that prefix. Keep the complete export with its existing row contents and order. Use the definition editor for title, description, handler and tag changes. The export excludes protected management definitions, deletions and quarantined conflicts.

Preview the submitted text to see each enablement change. Apply against the preview revision. A missing row, altered definition or stale revision rejects the whole submission. A successful apply records a single durable management receipt for the transaction, including when the preview proposes zero changes. The manifest editor accepts up to 2 MiB of UTF-8 text.

For MCP, call `host.catalog.edit` in run mode with `action` set to `import`, the `manifest` text and its `expectedRevision`. Where the catalog ID is unused, `host.catalog.import` also accepts the manifest and revision. An installation with an existing definition or deletion at that ID keeps its history and can use `host.catalog.edit` for manifest imports.

Peer history imports use versioned, checksummed snapshots. Validation checks definitions, registered handler bindings, ancestry and completeness before the database changes. Successful batches commit their history and discovery updates together.

## Reproduce the storage checks

Run with Node.js 24 from the application root.

```sh
node --test test/catalog.test.mjs test/app.test.mjs test/link.test.mjs test/operations.test.mjs test/reconcile.test.mjs
```

The catalog test builds two separate WAL databases with 1,024 deterministic definitions and 1,021 ready entries in each index. Eight queries cover ready, edited, disabled, deleted and quarantined definitions and the accented tag *référence*. The test compares ranked results and committed history before and after rebuilding. It then leaves one committed index entry missing and terminates a real rebuilding worker just before commit. A concurrent reader observes the former committed index. On restart, the recovered twin matches the complete history and ranked results from the other twin.

The 1,024-definition fixture passed on two Windows PCs with independent disposable databases. Each run verified the same ranked search results after recovery. The following single-run timings describe these tests only.

| Node.js | Eight queries before | Eight queries after | Rebuild | Reopen and recover |
| --- | ---: | ---: | ---: | ---: |
| 26.13.0 | 2.53 ms | 3.02 ms | 40.50 ms | 238.49 ms |
| 24.18.1 | 2.44 ms | 2.45 ms | 60.97 ms | 109.20 ms |
