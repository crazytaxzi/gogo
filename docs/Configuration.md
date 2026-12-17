# Local configuration and recovery

The source setup entry point, Windows Control Center and browser console share configuration schema 2. The local state directory holds a continuity database with the installation identity, current profile, revision, and previous accepted profile. Console edits require the local console session token. Console preview and cancellation leave the saved revision intact. Concurrent edits return a stale-revision error. Reload and reconcile those edits before resubmitting.

| Setting | Default | Activation |
| --- | --- | --- |
| Machine installation identity and state directory | Explicit setup arguments | Fixed per installation |
| Local name, peer name, and diagram side | Machine ID, Peer, left | Next console refresh |
| Peer machine ID | Empty | Used when establishing a new peer attachment. Existing connections require a reconnect. |
| Server title, compact protocol mode, and search limit | Machine ID, off, 3 | Next MCP process start. Reconnect clients to refresh negotiated capabilities. A launch flag can select compact mode. |
| Public MCP endpoint and separate tunnel and OAuth reference names | Empty | Saved for provider qualification. Verify both provider bindings and the authenticated destination from the dedicated service identity before enabling a public route. |
| Recovery procedure | Built-in five-step procedure | Next incident, after explicit review. The incident journal retains its original text and SHA-256 digest. |

For provider qualification, enter the HTTPS resource assigned to the local service. The endpoint field accepts an HTTPS DNS address with an optional port and a path made of slash-separated letters, digits, dots, underscores, hyphens or tildes. User information, queries, fragments and traversal segments are refused. The reference fields accept local names, up to 80 ASCII letters, digits, dots, underscores or hyphens, starting with a letter or digit. They identify distinct provider credential purposes. Credential resolution, service-identity authentication and public routing require the provider integration. Keep credential values in the provider or credential store.

## Setup entry

Run the repository's Node entry point with --setup, --machine ID and --state ABSOLUTE_DIRECTORY. A setup invocation without --config initializes a new installation at the given path or reads the existing installation. The JSON response contains the revision, current configuration and generated documents. Work from the MCP-Startup.json string under documents and save it to a setup working folder. Set the fields, then call the entry point with --config MCP-Startup.json --preview. Preview checks against the same schema that both consoles use and returns the candidate documents. The first setup invocation establishes the fresh default profile.

For an ordinary profile change, apply with --config MCP-Startup.json. When changing recovery steps, save the generated candidate MCP-Recovery.md, read it, and then apply with --config MCP-Startup.json --recovery MCP-Recovery.md --review-recovery. Setup compares the submitted Markdown against the generated procedure before committing the change. Saved profile changes and last-good retention occur in the same SQLite statement. The working documents and previews may contain local reference names. Keep them private.

A local console can display the generated documents before commit. An accepted change to recovery updates the procedure for the next incident. An incident that opened before procedure pinning retains its original journal and has no procedure snapshot. Restore Last Good commits the prior accepted profile against the displayed revision. It also restores the prior reviewed recovery steps. It requires an existing prior profile.

## Portable settings

The portable export contains the diagram side, compact mode, search limit and checked recovery step identifiers. An import applies those allowlisted fields to the current profile while preserving the installed machine labels, peer identifier, endpoint and reference names. Preview, review and stale-revision checks apply to imports as well. Store portable files separately from the local profile and working setup documents.

## State isolation

| State | Authority and storage |
| --- | --- |
| Signed software | Signed payload and manifest verification are release gates. Profile edits apply to local state. |
| Local profile | Installation continuity database, with current and previous accepted profiles. |
| Provider credential bindings | Local configuration stores named references. Provider or owner credential stores hold credential values. |
| Offline trust | Establish independently on the target before validating signed installer or rollback material. |
| Expected model digest | A model update manifest or the independently verified model metadata must supply the expected digest to the model verifier. The configuration schema exposes no model binding. |
| Rollback copy | Signed software update and rollback remain release qualification work. Restore Last Good changes the local profile. |
| Incident journal and pending reports | Separate incident database tables. Changing a profile neither imports nor rewrites journal and pending-report rows. |
| Independent write witness | A database outside the state directory. Keep its latest valid history in place when recovering an older state directory. |

The service, setup, console, diagnostic probe and peer adapter accept the same explicit --write-witness ABSOLUTE_FILE binding. Choose it at first setup and use that same argument on every launch for that installation. The default binding is the sibling file with the suffix .write-witness.sqlite. For an explicitly bound installation, pass the same witness path to native components and to the peer adapter during enrollment and subsequent launches. The witness parent must already exist, and the witness must be outside the state directory. Peer enrollment, attachment and catalog reconciliation require the bound witness. If it is unavailable, the worker keeps standalone read access. Use separate storage and recovery procedures if a full-image rollback could revert the state directory and witness together. If both histories may have rolled back or the latest valid witness is unavailable, keep run operations offline pending independent reconciliation before any replay or new write. An older matching pair alone cannot establish what happened after the snapshot.

The portable export carries only the fields in Portable settings. Provider verification, delivery trust, model verification and signed software rollback have separate qualification and activation workflows.
