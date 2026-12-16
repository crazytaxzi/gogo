# How Twin runs locally

[Overview](../README.md) · [Interface reference](INTERFACES.md) · [Verification](TESTING.md)

Twin runs one logical machine per state directory. `GamePC` and `StreamingPC` are the two accepted role names. You can exercise both with disposable directories on one computer. That checks role selection, not communication between physical hosts.

## Entry points

| Entry point | Process boundary | Lifetime |
| --- | --- | --- |
| [MCP worker](../src/main.mjs) | A trusted client sends one JSON-RPC object per line on standard input. Standard output carries responses. | Owned by its parent. Close input when finished. |
| [Health probe](../src/check.mjs) | Starts a short-lived worker and checks its responses. | Exits with a JSON report. It does not update the supervisor's view of the network. |
| [Local console](../src/console.mjs) | Serves [the web UI](../src/ui/index.html) on loopback with a temporary session secret. | Stop the process to invalidate access. |
| [Windows desktop](../desktop/ConsoleSession.cs) | WPF starts its own application-local Node process. | Closing the parent input pipe ends the child. This desktop does not depend on an installed service. |
| [Windows broker](../service/Broker.cs) | One local named-pipe connection at a time. Each accepted connection gets a fresh [worker](../service/Worker.cs). | Foreground engineering mode and a Windows service entry point share lifecycle code. Service installation and sign-in recovery remain open. |

The broker requires the same unelevated identity and integrity level. A service running in a different account cannot use this pipe as a desktop bridge. The native desktop and the broker have separate child processes. Keep their test state separate.

## From a request to a result

1. [Framing](../src/main.mjs) bounds each input line to 8 MiB. [Protocol handling](../src/protocol.mjs) negotiates the profile and validates the MCP envelope.
2. [Application dispatch](../src/app.mjs) checks the selected mode, target and arguments. Search returns catalog matches. Description supplies the handler schema. Read and run have different access checks.
3. The [catalog](../src/catalog.mjs) maps a definition to an available handler. Editing a definition cannot inject new executable code. Disabled and conflicting definitions stay out of ordinary search.
4. A mutation requires an operation ID and an explicit role. [Operations](../src/operations.mjs) records a claim before invoking the handler. A matching completed request can replay its recorded outcome. Different input under the same ID is a conflict.
5. A crash between an external effect and its receipt can leave an uncertain outcome. Inspect the receipt **and the actual target** before deciding how to proceed. A new ID could repeat the effect.

## Durable state

[Continuity](../src/continuity.mjs) checks the installation and stores at startup. Keep the directory private. State is tied to a role. Keep each database together with any SQLite journal, WAL and shared-memory files.

| Store | What it represents |
| --- | --- |
| `catalog.sqlite` | Tool definitions, revisions, conflict branches and full-text search |
| `operations.sqlite` | Operation identity, request digest and recorded results |
| `incidents.sqlite` | Observations, operator decisions and locally pending events |
| `continuity.sqlite` | Installation identity and local evidence used to detect inconsistent stores |

A missing store warrants investigation. Recreating it or restoring just one database can break consistency. A local witness cannot establish freshness if the entire machine image is rolled back. There is no qualified backup or disaster recovery procedure yet.

## Peer and incident boundaries

[Link framing](../src/link.mjs) and the [peer adapter](../src/peer.mjs) rely on a parent to supply an authenticated ordered stream. Integration tests exchange heartbeats and catalog changes between isolated instances. Only the peer heartbeat can be queried over an attached link. A separate adapter process cannot attach itself to an already running stdio worker.

The [incident model](../src/incidents.mjs) distinguishes healthy, down and unobserved inputs. Takeover places an incident on hold. Help records local intent. Release returns control to the incident logic. These decisions and the outbox survive locally. They do not send messages, repair services or switch remote routes.

See [remaining delivery work](ROADMAP.md) for the physical pairing, session, recovery and release requirements.
