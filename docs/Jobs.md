# Local jobs

A job runs a supported read on the physical machine that accepted it. The current workload computes the SHA-256 digest and size of a regular file. It reads up to 16 GiB in 1 MiB chunks on a worker thread. The scheduler checks the current catalog authorization before each attempt. The worker verifies the file and its identity at execution time and rejects protected state files, including hardlink aliases. It records a failure if it detects that the file changed during the read.

## States and limits

| State | Meaning |
|---|---|
| `QUEUED` | The job is durable and waiting for a worker. |
| `RUNNING` | A worker has been assigned. Progress reports processed bytes and the total bytes once the file has opened. |
| `CANCELLING` | A cancellation is durable. The scheduler is waiting for the worker to exit. |
| `COMPLETED` | The worker finished and the result is durable. |
| `CANCELLED` | The scheduler skipped the queued read or its worker has exited following cancellation. |
| `FAILED` | The attempt failed. The job status contains an error code. |

Each state directory admits up to eight active jobs, including cancelling jobs, and runs up to two worker threads. Status typically reflects worker progress on the next 100 ms scheduler poll. A worker occupies its slot until exit. The scheduler requests termination after 120 seconds per attempt. Cancellation and timeout depend on the operating system returning from any in-progress filesystem I/O.

A queued cancellation commits immediately. A running cancellation wins if it commits before worker finalization. Once a job is terminal, a later cancellation returns that terminal status. After a job finishes, the ledger retains up to 256 terminal status records. It clears the source path from each terminal record. Authenticated submission and cancellation receipts follow the operation ledger's lifetime and can outlive job status. A replay of a submission receipt returns its original job ID and initial state. Read the job status for its current state.

## Restarts

The job records and provider receipts share the continuity-protected operations database. Submission and cancellation commit their state transition and provider receipt in one SQLite transaction. The operation journal can use that receipt to reconcile a dropped reply without creating another job or applying another cancellation.

One scheduler owns the worker slots for each state directory. Another job-enabled worker can take over the same queue after that scheduler exits. Setup, the diagnostic probe and the peer adapter leave scheduling to the serving worker. The scheduler holds an SQLite write lock in `jobs.scheduler.sqlite` and releases it after all workers exit on orderly shutdown. The operating system releases the lock when the process dies. The operations database records the identity of the installed lock file. Keep the lock file with the corresponding installation state. A missing, replaced or unsafe lock blocks new job submissions and scheduling. Preserve the file and its identity.

When a scheduler takes ownership, it finalizes interrupted cancellations and queues interrupted reads in their original order. The next attempt starts at byte zero and uses the pinned capability revision and current file contents. After three interrupted attempts, status becomes `FAILED` with `JOB_INTERRUPTED`. Completed, cancelled and failed records are never redispatched. Jobs stay local to the accepting machine and its existing state directory.

## Scheduler unavailable

If this worker cannot use its scheduler lock, `host.mcp.heart` reports `jobs.state: "blocked"` and a `jobs.error` code. `JOB_SCHEDULER_DISCONTINUITY` denotes a missing or replaced lock, `UNSAFE_STATE` marks an unsafe file, and `JOB_SCHEDULER_UNAVAILABLE` reports other scheduler failures.

When the primary state and the required write authority remain healthy, standalone operations continue. Job status and cancellation remain available for existing records. New submissions receive a durable refusal, and an identical retry of an earlier submission still replays its original receipt. Restore access to the original lock file and restart the worker. After a confirmed blocked refusal, use a new operation ID when submitting again. Keep uncertain outcomes under their original operation IDs. See [retry guidance](INTERFACES.md#local-hash-jobs).

A job opens only a regular file through the operating system's filesystem APIs. The worker rejects UNC paths and symbolic links. Filesystem paths mounted by the operating system, including network-backed mounts, follow the operating system's I/O and permission behavior.
