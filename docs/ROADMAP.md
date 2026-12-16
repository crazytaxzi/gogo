# Revision 6 delivery gates

[Overview](../README.md) · [Current architecture](ARCHITECTURE.md) · [Verification](TESTING.md)

The intended product is one installable Windows application for two independently operating PCs. The current publication is an engineering source checkpoint. Each row below needs implementation or qualification before a release can be considered.

| Area | Required evidence |
| --- | --- |
| Windows lifetime | Signed service installation, startup before login, dedicated identity, an authenticated user-session bridge, logout survival and automatic restoration after sign-in or restart |
| Connectivity | Independent authenticated entry points, fresh pairing, discovery, SSH transport, verified physical routing in both directions and no wrong-target effects |
| Continuity | Durable jobs, cancellation, safe catalog upgrades, partition conflict handling, external rollback detection, operator reconciliation and no duplicated effects |
| Recovery | Independent watchdog, maintenance controls, offline recovery decisions, bounded repairs and verified restoration after single, simultaneous and intermittent failures |
| Integrations | Real notification delivery and replies, browser automation in Chrome and Firefox, and verified application and media workflows on each host |
| Control Center | Live integrated status, keyboard and screen-reader checks, scaling, actionable errors, operator walkthrough, support export and load measurements |
| Distribution | Dependency inventory and redistribution rights, signed manifest and installer, clean install, interruptions, repeated reboots, update, repair, removal and offline rollback on both PCs |

## Evidence standard

Record the exact source tree and build inputs, environment, expected result, observed result and any skipped checks. Keep raw diagnostics private. Repeat affected tests after corrections. A simulated role is useful for regression tests but cannot qualify a physical route. Release review and deployment authorization are separate decisions.
