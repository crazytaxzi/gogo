# How Twin runs locally

[Overview](../README.md) · [Interface reference](INTERFACES.md) · [Verification](TESTING.md)

Twin binds each state directory to one installation ID. Use 1–64 ASCII letters, digits, underscores or hyphens, starting with a letter or digit. `host` and `remote` are reserved. Exercise `Node-A` and `Node-B` with two disposable state directories on one computer. Physical pairing needs its own tests. Display names are editable independently of the installation ID.

## Entry points

| Entry point | Process boundary | Lifetime |
| --- | --- | --- |
| [MCP worker](../src/main.mjs) | A trusted client sends one JSON-RPC object per line on standard input. Standard output carries responses. | Owned by its parent. Close input when finished. |
| [Setup entry](../src/main.mjs) | Setup uses the same versioned profile and document validator as the browser and Windows consoles. | Preview the generated startup and recovery documents, then commit the reviewed revision. |
| [Health probe](../src/check.mjs) | Starts a short-lived worker and checks its responses. | Exits with a JSON report. It does not update the supervisor's view of the network. |
| [Local console](../src/console.mjs) | Serves [the web UI](../src/ui/index.html) on loopback with a temporary session secret. | Stop the process to invalidate access. |
| [Windows desktop](../desktop/ConsoleSession.cs) | WPF starts its own application-local Node process. | Closing the parent input pipe ends the child. This desktop does not depend on an installed service. |
| [Windows broker](../service/Broker.cs) | One local named-pipe connection at a time. Each accepted connection gets a fresh [worker](../service/Worker.cs). | Foreground engineering mode and a Windows service entry point share lifecycle code. Service installation and sign-in recovery remain open. |

The MCP pipe requires the same unelevated identity, integrity level and Windows session. The desktop and broker have separate child processes. Keep their test state separate.

## Windows session availability

When configured with `--desktop-user` and an intended user SID, the native broker owns a separate [session monitor](../service/SessionMonitor.cs) in Session 0. Its channel name is the broker pipe name followed by `-desktop`. A [signed-in parent](../service/SessionAgent.cs) runs under the intended unelevated account and supervises its fixed presence worker. The [channel](../service/SessionChannel.cs) checks the configured owner, client token, physical console session and input desktop. The worker responds to a fresh challenge with an availability flag. This protocol has no desktop command or file operation.

The monitor expires stale replies and stops publishing readiness on disconnect. If the worker crashes, its parent allows up to three replacements in ten minutes, with delays of one, two and four seconds. If the parent exits, the child loses its input pipe and exits. The parent itself still needs an installed session lifecycle manager. Status is diagnostic evidence only. A same-user process could report false presence. Never use it alone to authorize desktop work.

The packaged worker can read the latest observation through a separate, per-instance service-account channel. The `desktop` field in `host.mcp.heart` reports status and, for fresh ready samples, age in milliseconds. The response also carries the local incident observation. Peer heartbeats omit this data. A missing desktop does not prevent local background calls. The standalone Control Center has its own process and does not inherit an installed service connection.

## From a request to a result

1. [Framing](../src/main.mjs) bounds each input line to 8 MiB. [Protocol handling](../src/protocol.mjs) negotiates the profile and validates the MCP envelope.
2. [Application dispatch](../src/app.mjs) checks the selected mode, target and arguments. The legacy and direct discovery paths share the same tool definitions and handler schemas. Search defaults to three ranked ready matches. An unavailable call reports the reason, known machine, observation freshness and next action without exposing internal errors.
3. The [catalog](../src/catalog.mjs) maps a definition to a registered handler. The [local toolbox](Toolbox.md) reviews changes against the current revision and tests saved read-only definitions with ordinary handler checks. Its full-text index derives from ready definitions and is rebuilt transactionally. Disabled and conflicting definitions stay out of ordinary search.
4. A mutation requires an operation ID and an explicit installation ID. [Operations](../src/operations.mjs) records the request digest and claim. [Continuity](../src/continuity.mjs) checks the independent write witness and reserves the operation before dispatch. Stale writer generations cannot dispatch new effects.

5. A matching completed request replays its verified outcome. Reuse of the same ID with different input is a conflict. Catalog, incident and job mutations store authenticated provider receipts transactionally with their changes. File operations reconcile from recorded intent, preconditions and verified filesystem evidence. Verified refusals replay under their original ID. When recovery or discard may already have changed a file, an ambiguous outcome requires reconciliation from retained evidence. See [write safety](WriteSafety.md) and [native file rehearsal](Rehearsal.md).

## Durable state

[Continuity](../src/continuity.mjs) checks the installation and its stores at startup. Keep the state directory private. When taking a consistent database snapshot, use SQLite-aware tooling or stop the owning processes and preserve each database with any required journal, WAL and shared-memory files.

| Store | What it represents | SQLite journal |
| --- | --- | --- |
| catalog.sqlite | Tool definitions, revisions, conflicts, the rebuildable full-text index and authenticated write receipts | WAL |
| operations.sqlite | Operation identity, request digests, claims, recorded outcomes, job queue and authenticated job receipts | WAL |
| jobs.scheduler.sqlite | Local SQLite lock for one active scheduler per installation. The operations database pins this file identity. | Rollback journal |
| incidents.sqlite | Observations, decisions, pinned recovery procedures, authenticated decision receipts and queued reports | WAL |
| continuity.sqlite | Installation and store identity, current and previous configuration revisions, peer enrollment and the local write-witness binding | Rollback journal |
| Independent write witness | Writer generation, effect reservations and authenticated outcomes. The file is outside the state directory and can be bound explicitly at setup. | Rollback journal |

The [configuration guide](Configuration.md) describes the local schema, generated documents, allowlisted export and write-witness binding. Recovery procedure snapshots belong to their incidents. Provider values belong in the provider or credential store. Signed software, offline trust, model metadata and software rollback remain separate release gates. See [local jobs](Jobs.md) for scheduler limits and restart behavior.

Preserve the latest valid write witness independently when recovering an older state directory. Restoring both stores together from an old snapshot can hide intervening writes. If the latest witness is unavailable or rollback cannot be ruled out, keep effect operations offline pending independent reconciliation. Keep the original operation ID, receipts and actual target evidence available for review. Whole-machine disaster recovery remains unqualified.

## Peer and incident boundaries

The trusted parent gives the [peer adapter](../src/peer.mjs) an ordered stream and provides its local credential through a separate control channel. [Enrollment](../src/enrollment.mjs) pins both certificates and checks reciprocal installation IDs and admission receipts over TLS 1.3 before [link framing](../src/link.mjs) begins. Peer enrollment, attachment and catalog merges require the bound write witness. Replacing a peer invalidates the old enrollment. Integration tests exchange heartbeats and catalog changes between isolated instances. Only the peer heartbeat can be queried over an attached link. A separate adapter process cannot attach itself to an already running stdio worker.

The [incident model](../src/incidents.mjs) distinguishes healthy, down and unobserved inputs. Takeover places an incident on hold. Help records local intent. Release returns control to the incident logic. The decision journal and report queue survive locally. Control Center reads the current incident and recent history from this local state. Service repair and route switching remain separate.

See [remaining delivery work](ROADMAP.md) for the physical pairing, session, recovery and release requirements.
