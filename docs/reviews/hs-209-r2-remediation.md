# HS-209-R2 remediation report

24 December 2026 · Uncommitted working tree on `382900f` · [Independent review](hs-209-r1-review.md) · [ADR-003](../adr/003-queue-and-worker.md) (still Proposed) · [ADR-005](../adr/005-scoring.md) · [Runbook](../operations/scoring-worker.md)

**R1–R8 are fixed. Each reproduction from the review was run against the old code, where it failed as described, and against the new code, where it no longer does. R9 is fixed in code, but the 14 live Redis tests have not run:** this machine has no trusted Redis. CI is set up to run them against the official `redis:8.2` image.

Recommendation: HS-210 can start against the [read service](#read-service-contract-for-hs-210) once this change is independently approved. Deployment has [further prerequisites](#before-production).

## Findings

Paths are relative to `apps/api/src/`. Regression tests for R1, R3, R4, R5 and R7 are in [scoring-recovery.integration.test.ts](../../apps/api/test/scoring-recovery.integration.test.ts), one block per finding.

| Finding | Before | After | Correction |
|---|---|---|---|
| **R1** Late acknowledgement erases a reset | 1 run, 0 pending, 0 scores. Next pass dispatches nothing | Acknowledgement refused, 1 pending. Next pass restores the score | Every request has a random `scoringRevision`. A reset replaces it on all retained runs, before and after deleting. Clearing a marker must match it (`scoring/store.ts:119`, `scoring/recovery.ts:8`) |
| **R2** Purged evidence decides | Flaky, quarantine eligible | Unknown, not eligible. The obsolete score is deleted by the next pass | Shared read service (`scoring/read.ts:170`) and a bounded sweep (`scoring/reconcile.ts:196`). [Tests](../../apps/api/test/scoring-read.integration.test.ts) |
| **R2** Waiting evidence is ignored | Flaky, eligible, with 1 upload waiting | `pending`, not eligible. "Flaky" is shown as previous | Same |
| **R3a** Late failure blocks a reset or purge | Dead series, 1 pending, nothing dispatched | A live worker blocks the operation. A silent one can no longer write. 1 dispatched, 0 dead | The worker stays announced until accounting ends. Accounting updates only its own attempt and never inserts (`scoring/attempts.ts:42`) |
| **R3b** Old contention revives a dead series | Dead became retrying | Stays dead | Same |
| **R3c** Shutdown deletes a failure | Record deleted, 0 batches done | Record kept | An attempt that did nothing is released, not resolved. Score and refresh failures are separate records |
| **R4** Crash loop, queue lost or kept | 5 crashes, no record. A healthy repository starved | Healthy repository scored after the first crash. Dead after exactly 5 | Attempt with token and lease, registered before the work (`scoring/attempts.ts:91`, `:104`) |
| **R5** Worker clock ±200 days | Retry delayed 200 days, or never delayed | Retry after 1 s | All stored times come from MongoDB. Impossible ones count as reached (`scoring/attempts.ts:18`) |
| **R5** API clock ±200 days | One bad report blocked the series; negative skew stored a receipt time already past retention | Refused, or stored with the correct receipt time. Valid work is scored | MongoDB's clock at admission (`ingest/service.ts:71`). Implausible stored reports are left out (`scoring/context.ts:74`) |
| **R6** Old re-run restores a retired leg | Flaky, eligible | Stable, two historical environments | Cohort by run ID ([score.ts](../../packages/shared/src/scoring/score.ts), [tests](../../packages/shared/test/scoring/score.test.ts)) |
| **R7** Overlapping operations | Scoring resumed inside the second one | Second one refused with `OPERATION_IN_PROGRESS` | One owner per repository, with token and lease (`scoring/activity.ts:84`) |
| **R8** Status writes to Redis | Two `HSET`. A read-only account looked "unreachable" | Four reads. The nondefault concurrency 7 is reported and kept | Separate reader (`queue/inspect.ts:14`). [Tests](../../apps/api/test/redis.test.ts) |
| **R9** Live tests touch foreign data | Killed all clients. Deleted keys under the standard prefix | Only names and keys with the suite's random prefix | [Helper](../../apps/api/test/redis.ts), [suite](../../apps/api/test/queue.integration.test.ts). **Not yet run live** |

## Invariants

**Persistence**

1. A marker is cleared only for the exact request that was read, and only if all its tests were written under a confirmed claim.
2. A reset or purge interrupted at any step leaves scoring off and its requests in place. Repeating it completes it.
3. Only opening an attempt can create a record in `scoring_failures`. Every later change must name the attempt's token.
4. Dead ends only through `retry`, a reset or a purge.
5. No stored deadline, lease or expiry depends on the clock of an API or worker host.
6. Each step is one conditional write to one document. No transactions are needed.

**Reading**

1. A score counts only if its epoch is the series' current one.
2. A label has authority only if nothing in its comparison scope is waiting, including environments without a score.
3. If a series changes during a read, the read is repeated. If it keeps changing, the answer is `pending`.
4. Validity is checked before filtering, ranking, counting and paging.

## Attempt lifecycle

```
due ──open──▶ running ──success──▶ (record deleted)
 ▲              │  │
 │              │  └──failure──▶ retrying ──allowance used up──▶ dead ──operator──▶ due
 │              │                   │
 │              └──lease ends──▶ counted as crash, same path
 └──────────── deadline reached ────┘
```

- **Lease:** 60 s, renewed every 10 s. While it runs, other deliveries answer `busy` and the reconciler skips the series.
- **Crashes:** 30 s, 1, 2 and 4 min of backoff, dead at the fifth. The count survives other job IDs and a lost Redis.
- **Not charged:** a clean shutdown, or a crash after the attempt's first upload was acknowledged.
- **Charged like a crash:** a shutdown that exceeds its 45-second deadline.

## Purge and reset

| Guarantee | How |
|---|---|
| One operation at a time per repository | One conditional write claims `repos.scoringOperation` |
| No operation releases another's hold | Release must match the owner's ID |
| A failed operation keeps scoring off | Its record stays. Any purge, or a reset of the same series, takes over |
| A replaced command stops | It proves ownership before each destructive step |
| An operator's pause is separate | Different field. `resume` cannot end an operation, and an operation does not remove the pause |

One gap remains: a process suspended for over a minute exactly between proving ownership and sending a delete still sends it. Uploads must be stopped during a purge, as before.

## Read service contract for HS-210

`readTestScores(db, repoId, query)` in [read.ts](../../apps/api/src/scoring/read.ts). Do not read `scores` directly.

| Query | |
|---|---|
| `branch` | Required |
| `tests` | Up to 200 keys. Each gets an answer, with model details |
| `status`, `classification` | Filters. `classification` matches current answers only |
| `limit`, `after` | Page size up to 200 (default 50), and the previous page's `next` |

| Answer | |
|---|---|
| `items[].status` | `current`, `pending`, `incomplete`, `historical` or `unavailable`. [Definitions](../adr/005-scoring.md#reading-scores) |
| `items[].classification`, `score`, `quarantineEligible` | `unknown`, `null` and `false` unless `current` |
| `items[].previous`, `historicalFlaky` | History. Show it as such |
| `items[].series` | Each environment, whether it is current, and which one decided |
| `counts`, `classifications`, `quarantineEligible` | Whole branch or requested tests, independent of filters and page |
| `pendingUploads`, `asOf`, `next` | Backlog of the branch, time of the answer, next page |

Rules for callers:

- **Authorize first.** The service takes a repository ID and does not check who is asking.
- **Read again immediately before acting,** for example before a quarantine. An answer holds for its `asOf` only.
- **Pages are not a snapshot.** A test can move between pages if scores change in between.
- `null` means the repository does not exist.

## Checks

| Check | Result |
|---|---|
| `npm test` | **616 passed, 0 failed, 14 skipped** (live Redis). Shared 233, API 285, web 14, Action 84 |
| Lint, type check, production build, `git diff --check` | Pass |
| MongoDB tests | Real standalone 8.0.4, one database per test |
| Repeated process deaths | Five real child processes killed in a row, with the queue lost and kept, and a healthy repository alongside |
| Mutation check | 34 guards removed one at a time. The tests caught 33. The missing test, for releasing a hold one no longer owns, was added and catches the last |
| Failover, three local nodes | Six elections in each of two complete runs, one with the CPU saturated. 97 and 26 uploads, none failed, none left pending, scores equal to a full rebuild |
| Action bundle | Unchanged, `1dc1f801…7951c` |
| Label-blind reference replay | 50 reports, 40 identities, 2,000 executions, 1,570 passes, 430 failures. Fixtures identical to the commit |

One earlier failover run ended with a script error while the machine was almost out of memory. Its cause was not captured and it did not recur.

**Not done**

- **Live Redis.** The 14 tests type-check but have never run in this form. Docker, WSL and Redis are not installed here. Run them as the [runbook](../operations/scoring-worker.md#run-every-test) describes, or through CI. The isolation helpers and `status` were tested against a small stand-in server that records commands.
- **Online dependency audit.** Still outstanding.

### Performance

Old and new code were run alternately on the same data. The scores are identical.

| 50 MiB history | HS-209 | HS-209-R2 |
|---|---:|---:|
| 10,000 tests, load and score (2 runs each) | 5.4, 6.2 s | 6.2, 5.0 s |
| 2,000 tests, load and score (3 runs each) | 4.9–5.8 s | 5.0–5.5 s |
| Peak heap, 10,000 tests | 139–160 MiB | 139–159 MiB |

No regression is visible. Both versions were slower than the 2.5–3.1 s in the HS-209 report, so that difference comes from the machine.

The read service examines every score of a branch to count and rank it:

| Tests × environments | One page | One test |
|---|---:|---:|
| 1,000 × 3 | 0.13 s | 8 ms |
| 10,000 × 3 | 0.8 s | 21 ms |
| 20,000 × 5 | 2.7–2.9 s | 13 ms |

This is enough to start HS-210. If branches of that size become normal, cache the summary or store it.

## Upgrade

Affects development databases only. New indexes are created at startup and three old ones are unused. Drop `scoring_failures`, whose key changed. See the [runbook](../operations/scoring-worker.md#upgrade-a-database-from-before-hs-209-r2).

## Before production

1. Run the live Redis tests, then redelivery after a stalled job, restart with a backlog, and loss of Redis under load.
2. HS-211: log field names (R10), failure listing beyond 200 (R11), memory limits with the API and worker together (R12), index upgrade on existing databases (R13), readiness that notices missing progress (R14).
3. Supervise the worker as its own process with a stop timeout above 45 seconds. Otherwise ordinary deployments count as crashes.
4. Alert on `deadSeries`, `unfinishedOperations`, `oldestPendingMs` and `futureDatedUploads`.
5. Complete the online dependency audit in an authorized environment.
6. Consider sending GitHub's `run_number` with uploads. Its order is documented, so `RUN_ORDER_CONFLICT` would no longer be needed.
