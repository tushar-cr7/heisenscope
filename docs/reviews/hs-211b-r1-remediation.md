# HS-211B-R1 · Production-safety remediation

**Date:** 27 Dec 2026
**Scope:** the confirmed findings of the [HS-211B review](hs-211b-verification.md), nothing else
**Tree:** uncommitted, on `hs-210-dashboard` at `9917c3a`, on top of the uncommitted HS-211A work

## Result

**All confirmed findings are fixed and ready for an independent retest.** Every reproduction from the review fails on the old code and passes on the new code. The local suite has 958 passing tests and 16 skipped ones, all of which need a Redis server.

**Production stays blocked.** The 16 live Redis tests have still never run. The dependency audit and the hosted workflow run have not happened either. Destructive commands remain disabled outside a local database (`DESTRUCTIVE_OPERATIONS_APPROVED = false`).

## Findings and resolutions

| # | Finding | Resolution |
|---|---|---|
| 1 | P1 · A replaced purge deletes a recreated test identity | A purge or reset is now alone in its repository. Nothing takes over automatically. Test names get a new random `incarnation` each time they are created |
| 2 | P1 · An upload is confirmed although a purge removed its run or names | A purge waits for admitted uploads, and new ones are refused. The API checks the names again before it answers `stored`, and a retry restores missing ones |
| 3 | P2 · An expired lease does not revoke ownership | Leases are gone. Recovery names the operation and is refused while its process exists |
| 4 | P2 · The migration drops an unmanaged index | Only the planned names are dropped, after the full definition was compared twice. Unexpected definitions block |
| 5 | P2 · 100 pending series hide a stalled worker | Demand is judged over complete sweeps |
| 6 | P2 · A failed health listener leaves a live worker | The listener is bound before anything else starts. Failure ends the process with code 1 |
| 7 | P2 · The release workflow cannot be started from a branch | Prerequisites and procedure for an isolated repository are [documented](../operations/release-candidate.md). A gate rejects skipped tests |

## Before and after

The same probe script ran against the unmodified and the changed code. "Runs / names" is what was stored at the end.

| Schedule from the review | Before | After |
|---|---|---|
| **1.** An upload has written its names but not its run. Purge A is suspended before a delete, purge B replaces it, the upload finishes, A resumes | Upload `stored`, then 1 run / **0 names** | Both purges are refused with `UPLOADS_ACTIVE`, the upload is `stored`. 1 / 1 |
| **2.** A purge runs between a stored run and the check of its names | Upload `stored`, but **0 runs** / 1 name | Purge refused with `UPLOADS_ACTIVE`. 1 / 1 |
| **3.** Writing the names fails after a purge | Upload `stored`, 1 / **0**. The retry says `duplicate`, still 0 | Purge refused. With the names removed by hand: 503, then the retry says `duplicate` with 1 / 1 |
| Hidden `series_recent` and a custom index on a retired key | No blocker, **both indexes dropped** | Blocker `UNKNOWN_INDEX`, both intact |
| 100 pending series, nothing scored, 390 s | `stalled: false` | `stalled: true` |
| Health port occupied (real child process) | Still running after 8 s, with a heartbeat | Exit code 1 after 2.3 s, no heartbeat |

Schedule 1 ran on a standalone server, on a one-member replica set, and on three members with a real change of primary. Schedules 2 and 3 ran on the first two.

A further probe suspended purge A in the middle of its work, on a standalone server and with a change of primary. A second purge and an attempted recovery were refused with `OPERATION_IN_PROGRESS`, and uploads got 503. When A resumed it finished cleanly, and the next upload was stored as 1 / 1.

## Maintenance and recovery contract

[ADR-003](../adr/003-queue-and-worker.md#purge-and-reset) has the full rules, the [runbook](../operations/scoring-worker.md#pause-and-purge) the commands.

- **Mutual exclusion.** Uploads register in `repos.activeUploads`, operations in `repos.scoringOperation`. Both are conditional majority writes to the same document, so they cannot both succeed.
- **Drain before any change.** The operation waits for the worker, for admitted uploads, and for writes that the database is still executing. If they do not end within 90 seconds it lets go, and nothing has changed.
- **An interrupted operation keeps the repository closed** for uploads and scoring, without limit.
- **Recovery is explicit:** `--recover <operation id>`. It needs proof that the earlier writer cannot continue: it recorded its own end, or its process no longer exists on this machine. A suspended process blocks recovery.
- **Other writers must be stopped.** Purge, reset and `migrate apply` require `--writers-stopped`. This is the operator's word: code cannot detect earlier releases.
- **Changed behaviour:** a series reset now also refuses uploads while it runs. Before, only a purge did.

## Migration safety

- Definitions are compared with every option that MongoDB stores, including ones this code does not know.
- All planned indexes are checked again before the first is dropped, and each one again just before its own drop.
- A known name or a needed key with another definition blocks the whole migration. Unmanaged indexes are listed and kept.
- New blockers: `LIVE_UPLOADS` and `UNFINISHED_OPERATION`. Writers are looked for again before every step.
- The upgrade tests from all three schema releases pass: uploads, repositories, tokens and names are preserved, a restart works at every step, and a second run has nothing to do.

A small gap remains between the last check of an index and its drop, because MongoDB cannot drop conditionally. It matters only if somebody replaces an index during the maintenance window.

## Worker progress and startup

- The tests cover exactly 100 series with the real page size, and 1 to 16 series with pages of 5, including the exact multiples 5, 10 and 15. They also cover due refreshes, and recovery after a batch is scored or complete sweeps find nothing.
- After the last due work disappears without being scored, a stall clears only when a sweep that began afterwards ends. With many series that takes several passes. It never clears too early.
- The startup test runs the real worker with an occupied loopback port, and checks the exit code, the time and that no heartbeat is left.

## CI readiness

Prepared, **not registered and not run**.

- Both workflows: `contents: read`, no secrets, no deployment, no environment output, no uploads, `persist-credentials: false` on every checkout, and `npm ci` without its implicit audit.
- [require-tests.mjs](../../.github/scripts/require-tests.mjs) requires 14 passing queue tests in each of five runs and both restart tests: 16 distinct tests, no skips. Ordinary CI may skip only those two restart tests.
- Tried here with the exact commands: without Redis, Vitest exits with 0 and **the gate closes with 1**, in both workflows.
- Both files parse as YAML. GitHub itself has not checked them.
- **Starting the workflow includes the online audit**, which needs its own approval.

## Verification

| Check | Result |
|---|---|
| Full suite, standalone MongoDB 8.0.4, exact CI command | **958 passed, 16 skipped, 0 failed** |
| Maintenance, fencing, migration, processes, recovery, progress, ingestion, administration, worker, scoring reads, on a replica set | 283 passed |
| Lint, type check, production build | Passed |
| Action bundle rebuilt | Identical to the tracked file |
| `git diff --check` | Clean |

| Package | HS-211A | Now |
|---|---:|---:|
| Shared | 243 | 243 |
| API | 497 | 556 |
| Dashboard | 75 | 75 |
| Upload Action | 84 | 84 |
| **Passed** | **899** | **958** |
| Skipped (need Redis) | 16 | 16 |

**The new tests notice a regression.** Each of eight protections was removed in a temporary copy, and tests failed every time: upload admission, the drain, waiting for running writes, the proof that a process ended, the `incarnation`, the index comparison, its repetition before the drop, and the sweep logic.

**Seven existing tests were changed** because they asserted automatic takeover, which is now forbidden.

## Known limits

- **Recovery works only on the machine where the operation ran.** The same applies to clearing an upload whose process crashed. With a hosted API, one crashed upload would block purges of that repository for good. This must be solved before destructive commands are allowed in production.
- An operation that an earlier release started can be completed only by that release.
- Waiting for running writes needs the `inprog` privilege on a server with access control. This was tested only without access control.
- Each stored upload costs two more majority writes. Their effect on Atlas Free was not measured.
- All of this ran on Windows. Process detection and SIGTERM on Linux are first exercised by the workflow.
- The workflow uses movable tags for actions and images.

## Remaining release prerequisites

1. An independent review of this remediation.
2. The owner's approval to publish the code and its history to an isolated private repository, and separately for the online dependency audit.
3. One reviewed commit of the whole tree, then a passing [release-candidate run](../operations/release-candidate.md) at that commit.
4. The open decisions and hosted steps in the [production checklist](../operations/production-checklist.md): access to Atlas, the Railway plan, services, users and alerts.

Opening the destructive commands is not needed for the first release and has [conditions of its own](../operations/production-checklist.md#blocker-keep-destructive-operations-disabled).

## Working tree

Nothing was committed, pushed, merged, dispatched or deployed. No hosted service or held-out data was used. The tree also contains all uncommitted HS-211A work, so `git status` alone does not separate the two.

| New in this remediation | Purpose |
|---|---|
| `apps/api/src/db/admission.ts`, `writer.ts` | Upload admission, process identity |
| `apps/api/test/maintenance.integration.test.ts`, `held-writer.ts` | The three schedules and the contract |
| `apps/api/test/progress.integration.test.ts`, `release-gate.test.ts` | Stall detection, the gate and the workflow rules |
| `.github/scripts/require-tests.mjs` | The gate |
| `docs/operations/release-candidate.md`, this report | Documentation |

Changed: ingestion store and service, repository storage, `activity.ts`, `recovery.ts`, `health.ts`, `reconcile.ts`, the worker and its runtime, `migrate.ts`, `destructive.ts`, collections, indexes, log codes, the three admin commands, their tests, both workflows, ADR-002, ADR-003 and three operations guides.
