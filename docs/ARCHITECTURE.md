# How Twin runs locally

[Overview](../README.md) · [Interface reference](INTERFACES.md) · [Verification](TESTING.md)

Twin binds each state directory to one installation ID. Use 1–64 ASCII letters, digits, underscores or hyphens, starting with a letter or digit. `host` and `remote` are reserved. Exercise `Node-A` and `Node-B` with two disposable state directories on one computer. Physical pairing needs its own tests. Display names are editable independently of the installation ID.

## Entry points

| Entry point | Process boundary | Lifetime |
| --- | --- | --- |
| [MCP worker](../src/main.mjs) | A trusted client sends one JSON-RPC object per line on standard input. Standard output carries responses. | Owned by its parent. Close input when finished. |
| [Health probe](../src/check.mjs) | Starts a short-lived worker and checks its responses. | Exits with a JSON report. It does not update the supervisor's view of the network. |
| [Local console](../src/console.mjs) | Serves [the web UI](../src/ui/index.html) on loopback with a temporary session secret. | Stop the process to invalidate access. |
| [Windows desktop](../desktop/ConsoleSession.cs) | WPF starts its own application-local Node process. | Closing the parent input pipe ends the child. This desktop does not depend on an installed service. |
| [Windows broker](../service/Broker.cs) | One local named-pipe connection at a time. Each accepted connection gets a fresh [worker](../service/Worker.cs). | Foreground engineering mode and a Windows service entry point share lifecycle code. Service installation and sign-in recovery remain open. |

The MCP pipe requires the same unelevated identity, integrity level and Windows session. The desktop and broker have separate child processes. Keep their test state separate.

## Windows session availability

When configured with `--desktop-user` and an intended user SID, the native broker owns a separate [session monitor](../service/SessionMonitor.cs) in Session 0. Its channel name is the broker pipe name followed by `-desktop`. A [signed-in parent](../service/SessionAgent.cs) runs under the intended unelevated account and supervises its fixed presence worker. The [channel](../service/SessionChannel.cs) checks the configured owner, client token, physical console session and input desktop. The worker responds to a fresh challenge with an availability flag. This protocol has no desktop command or file operation.

The monitor expires stale replies and stops publishing readiness on disconnect. If the worker crashes, its parent allows up to three replacements in ten minutes, with delays of one, two and four seconds. If the parent exits, the child loses its input pipe and exits. The parent itself still needs an installed session lifecycle manager. Status is diagnostic evidence only. A same-user process could report false presence. Never use it alone to authorize desktop work.

The packaged worker can read the latest observation through a separate, per-instance service-account channel. `host.mcp.heart` exposes only status and, for fresh ready samples, age in milliseconds. Peer heartbeats omit this data. A missing desktop does not prevent local background calls. The standalone Control Center has its own process and does not inherit an installed service connection.

## From a request to a result

1. [Framing](../src/main.mjs) bounds each input line to 8 MiB. [Protocol handling](../src/protocol.mjs) negotiates the profile and validates the MCP envelope.
2. [Application dispatch](../src/app.mjs) checks the selected mode, target and arguments. Search returns catalog matches. Description supplies the handler schema. Read and run have different access checks.
3. The [catalog](../src/catalog.mjs) maps a definition to an available handler. Editing a definition cannot inject new executable code. Disabled and conflicting definitions stay out of ordinary search.
4. A mutation requires an operation ID and an explicit installation ID. [Operations](../src/operations.mjs) records a claim before invoking the handler. A matching completed request can replay its recorded outcome. Different input under the same ID is a conflict.
5. A crash between an external effect and its receipt can leave an uncertain outcome. Inspect the receipt **and the actual target** before deciding how to proceed. A new ID could repeat the effect.

## Durable state

[Continuity](../src/continuity.mjs) checks the installation and stores at startup. Keep the directory private. State is tied to an installation ID. Keep each database together with any SQLite journal, WAL and shared-memory files.

| Store | What it represents |
| --- | --- |
| `catalog.sqlite` | Tool definitions, revisions, conflict branches and full-text search |
| `operations.sqlite` | Operation identity, request digest and recorded results |
| `incidents.sqlite` | Observations, operator decisions and locally pending events |
| `continuity.sqlite` | Installation identity, versioned preferences, peer enrollment and local evidence used to detect inconsistent stores |

A missing store warrants investigation. Recreating it or restoring just one database can break consistency. A local witness cannot establish freshness if the entire machine image is rolled back. There is no qualified backup or disaster recovery procedure yet.

## Peer and incident boundaries

The trusted parent gives the [peer adapter](../src/peer.mjs) an ordered stream and provides its local credential through a separate control channel. [Enrollment](../src/enrollment.mjs) pins both certificates and checks reciprocal installation IDs and admission receipts over TLS 1.3 before [link framing](../src/link.mjs) begins. Replacing a peer invalidates the old enrollment. Integration tests exchange heartbeats and catalog changes between isolated instances. Only the peer heartbeat can be queried over an attached link. A separate adapter process cannot attach itself to an already running stdio worker.

The [incident model](../src/incidents.mjs) distinguishes healthy, down and unobserved inputs. Takeover places an incident on hold. Help records local intent. Release returns control to the incident logic. The decision journal and report queue survive locally. Control Center reads the current incident and recent history from this local state. Service repair and route switching remain separate.

See [remaining delivery work](ROADMAP.md) for the physical pairing, session, recovery and release requirements.
