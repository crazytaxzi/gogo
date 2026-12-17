# Roadmap

**D04 peer transfer checkpoint.** The LINK/2 session and dedicated ledger recover from interrupted delivery between two disposable workers. A separate TLS test verifies enrollment, peer replacement and held claims. The application refuses file access with `PROTECTED_STATE` until the Windows provider can retain source handles and prove an exclusive destination namespace. Real file transfers between PCs, replacement crash qualification and installed operation remain open. See [the packaged proof](Runner.md#packaged-peer-transfer).

[Overview](../README.md) · [Architecture](ARCHITECTURE.md) · [Verification](TESTING.md)

This repository is an engineering checkpoint. The native and browser consoles share local preferences. The package checks cover the settings payload and Windows engineering entry points. Local incident decisions and queued reports have regression coverage. The enrollment and durable identity checkpoint (B03) passed engineering tests, including packaged replay. The work below includes physical pairing and release qualification on both Windows hosts.

**B04 source checkpoint passed.** Setup and both consoles share a versioned configuration with validated edits, a portable export, last-good restore, reconnect notices and reviewed recovery procedures pinned to new incidents.

**B05 source checkpoint passed.** Durable claims, authenticated receipts and writer fencing passed source verification. Packaged broker and stdio replay passed in both MCP profiles at the source checkpoint. Source tests also cover replay of verified preflight refusals and preservation of evidence after an interrupted recovery or discard. Isolated restore tests covered an older state tree with the latest witness retained and a state tree whose enrolled witness was unavailable. A coordinated rollback of both histories remains unsafe until independent retention is proven.

**D01 source checkpoint passed for trusted local stdio.** Four fresh client sessions used both discovery paths and both interface sizes against one installation. The regression compares search, schemas, target and revision checks, refusal behavior, write receipts and job identity. Authenticated public route parity remains in E01, E03 and AC2.

**D02 source checkpoint passed.** The local toolbox passed revision-aware edit and test, atomic comment-based enablement, invalid import rejection and interrupted index rebuild checks. Ranked FTS5 results and committed history matched after interrupted rebuilds on two Windows PCs. See [local toolbox](Toolbox.md).

**D03 source checkpoint passed for local file hashing.** [Local jobs](Jobs.md) support persistent, bounded SHA-256 reads up to 16 GiB with progress and cancellation. Tests covered concurrent reads, responsive health checks, process loss, replay and failure of the scheduler lock. Direct hashes yield between chunks and share two in-process slots. Use durable jobs for progress, cancellation or restart recovery. Cross-machine ownership remains in F02.

**C05 source checkpoint passed for native file rehearsal.** The [file verifier](Rehearsal.md) passed independently on two physical Windows PCs with disposable NTFS fixtures and verified cleanup. The source tests also cover file staging, apply, rollback and interrupted recovery. Other provider effects remain live-only until qualified.

Installed qualification continues in C01 and J03. See [verification](TESTING.md) and [write safety](WriteSafety.md).

## Identity, setup and lifecycle

- [ ] **C01** — Complete the self-contained Windows installer. The [engineering package](../build/OfflinePackage.md) covers file authoring and inspection only. Validate prerequisites, register the service and prove independent startup in either install order.
- [ ] **C02** — Verify installed service startup before sign-in, controlled stop, reboot, fault and restart on both hosts. Exercise missing peer, internet loss and logout.
- [ ] **C03** — Restore the intended standard-user bridge after login, crashes and user switching. Check lock, unlock, logout, wrong-session rejection and a harmless real desktop action without stealing focus.
- [ ] **C04** — Implement signed updates, interrupted setup recovery, repair, offline rollback and removal. Preserve settings, owner data and newer edits.

## Capabilities, routing and continuity

- [ ] **D04** — Complete native system and development workflows. The [native checklist](NativeContracts.md) records prerequisites, outcomes and recovery for each native handler. Packaged Windows tests compare names, access modes and input schemas in both profiles, then exercise drive, process, service and event reads plus handle-bound stop of a disposable process, stale-identity refusal and receipt replay across a worker restart. [Native reads](NativeReads.md) also cover file ranges and hashes, search, media, Git, local network interfaces, Docker inventory and an anonymous check of the configured HTTPS endpoint. [File rehearsal](Rehearsal.md) and [write recovery](WriteSafety.md) cover isolated creation, staged replacement, rollback and replay. [Packaged transfer checks](Runner.md#packaged-transfer) include recovery after a lost assembly reply. New files and existing-file binary replacement support up to 16 MiB with verified parts; small base64 replacement remains limited to 1 MiB. Source fault injection now proves a pending web or Docker outage does not block an unrelated provider in either MCP profile and that the failed provider recovers without an implicit retry. Remaining work includes installed restricted-identity process qualification, service controls, direct peer transfer and real provider qualification, including physical outage isolation.
- [ ] **D05** — Qualify Chrome and Firefox in managed and signed-in sessions, including navigation, scoped reads, input, transfers, recording, replay and stale references.
- [ ] **D06** — Qualify OBS scene, stream and recording controls on isolated targets with verified outcomes.
- [ ] **D07** — Qualify Photoshop document and layer operations, undo, export and controlled script execution on disposable work.
- [ ] **D08** — Qualify VTube Studio expressions, hotkeys and model operations, including reconnection.
- [ ] **D09** — Qualify the optional assistant capability using synthetic data. Verify scoped storage, revisions, redaction and receipt recovery.
- [ ] **E01** — Verify two independent authenticated entry points under the intended service identity. Check scope, resource, physical destination and independent failure without changing live routes.
- [ ] **E02** — Prove authenticated discovery, pairing and SSH reconnect in either install order. Exercise address changes and prioritize heartbeat and catalog traffic during transfers.
- [ ] **E03** — Verify local and peer targets from both entry points, second-hop rejection and target continuity during a client switch mid-write.
- [ ] **F01** — Reconcile catalog changes across partitions. Merge independent edits, quarantine conflicts, preserve deletions and keep readiness local.
- [ ] **F02** — Prove exclusive ownership across nodes after late replies, disconnects, restarts, concurrent claims and cancellations.

## Recovery, handoff and Control Center

- [ ] **G01** — Establish independent supervision with timestamped checks, a single lease and maintenance and stop controls.
- [ ] **G02** — Persist operator incident decisions across disconnects and restores. Verify stale decisions, conflicting actions, held incidents and lost acknowledgments.
- [ ] **G03** — Qualify an offline recovery model with bounded execution, typed recommendations, timeout handling and independent supervisor authorization.
- [ ] **G04** — Bound repairs to the verified failed layer and three attempts per service per ten minutes across restarts. Honor stops, maintenance and holds.
- [ ] **G05** — Verify one signed offline reinstall per incident for proven damage, trusted inputs, state preservation and a bounded rollback.
- [ ] **G06** — Reconcile queued incident reports after reconnect. Record elapsed time, attempted and skipped actions, outcomes and remaining dependencies.
- [ ] **G07** — Qualify a demand-start, health-and-receipt-only Netcat standby with owner controls, bounded expiry and closure verified at both ends.
- [ ] **H04** — Prove durable task handoff on disposable WeKan work, including interrupted delivery, exclusive ownership, cancellation, resumption and reconciliation.
- [ ] **I01** — Complete Control Center status, decisions, toolbox editing, maintenance, updates, rollback, repair progress and redacted support export while public routes are unavailable.
- [ ] **I02** — Verify keyboard access, Narrator, high contrast, reduced motion, 100/150/200% scaling and focus behavior on both PCs. Observe an unfamiliar user complete setup and recovery.

## Named acceptance checks

- [ ] **AC1** — Verify authentication, scope and physical destination on both entry points, including invalid, expired, revoked and wrong-resource rejection.
- [ ] **AC2** — Verify equivalent owner authority across clients, routes and profiles and enforce read-only behavior.
- [ ] **AC3** — Verify Windows-authorized file operations across drives, including OS denial and preservation of unrelated files.
- [ ] **AC4** — Run the 40-case focused browser-read matrix and advanced workflows on both browsers, session types and hosts.
- [ ] **AC5** — Confirm a single diagnostic reports the machine, observation age, specific reason and a useful next step without exposing sensitive data.
- [ ] **AC6** — Invalidate readiness on session, version, application or dependency changes and require a fresh successful probe.
- [ ] **NC1** — Independently verify standby stays stopped at cold boot, login and idle.
- [ ] **NC2** — Exercise authorized isolated failover in both directions with authenticated health records and general command execution unavailable.
- [ ] **NC3** — Verify discovery loss, intentional stops, maintenance and stale triggers leave standby inactive.
- [ ] **NC4** — Under simultaneous failures, verify one active session per host, no duplicate repair and continued local operation.
- [ ] **NC5** — Reject wrong-peer, replayed, expired and invalid records. Verify local Stop and confirmed holds close the active window.
- [ ] **NC6** — Verify actual closure across monitor stalls, partitions, suspend, resume, reboot and link changes, including closure after three verified healthy SSH checks.

## Qualification and rollout

- [ ] **J00** — Keep release withheld until J01–J06 and all 12 named checks pass, independent review is complete and release defects are resolved.
- [ ] **J01** — Freeze and sign one candidate. Verify provenance, runtime redistribution, SBOM, dependency licenses, exact installer contents and identical payloads.
- [ ] **J02** — Prove independent clean Windows installation and operation on both hosts before pairing, with varied names, paths and install order.
- [ ] **J03** — Qualify lifecycle, recovery, signed upgrades, rollback and removal. Reconcile files, processes, services, tasks and registry state.
- [ ] **J04** — Measure the 20 efficiency workflows on both routes and interface sizes. Record success, target, latency, calls, bytes, retries, interference and actual tokens where available.
- [ ] **J05** — Confirm offline model targets, then grade blind cases on both hosts for correct decisions, valid requests, memory, latency and verified safe recovery.
- [ ] **J06** — Independently reproduce qualification and the setup, configuration, diagnostics, recovery and removal guides from the final candidate.
- [ ] **K01** — Obtain separate live rollout authorization for an exact signed candidate, risk review, rollback plan, schedule and owner walkthrough.
- [ ] **K02** — Activate one host at a time. Verify the signed build, recovery readiness, routing, user bridge, incident decisions and idle standby before proceeding.
- [ ] **K03** — Observe normal workloads, collect walkthrough results and close regressions. Record support ownership, update and recovery procedures and retained evidence.

Keep the exact source and build identities with qualification records. Repeat affected checks after changes. Keep raw diagnostics private.
