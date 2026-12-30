# HS-209 implementation report

**Date:** 24 Dec 2026
**Status:** Implementation complete and verified on a real local Redis and MongoDB. Everything below is uncommitted.
**Design:** [ADR-003](../adr/003-queue-and-worker.md) · **Operation:** [runbook](../operations/scoring-worker.md)

## What to review first

1. The claim confirmation and orphan removal in [store.ts](../../apps/api/src/scoring/store.ts). These delete data.
2. The reconciler's index seeks in [reconcile.ts](../../apps/api/src/scoring/reconcile.ts).

## Corrections from HS-208-R2

| Finding | Change | Evidence |
|---|---|---|
| N1: partial re-run hides a flaky leg | Legs from any attempt of the newest run are current ([score.ts](../../packages/shared/src/scoring/score.ts)) | Five tests, including the reviewer's exact case. Four failed before the fix |
| N2: slow large suites | Above 64 tests, one whole-series scan filtered in the worker ([load.ts](../../apps/api/src/scoring/load.ts)) | 117 s → 3 s with identical results. See [Performance](#performance) |
| N3: a wrong clock poisons a series | Time comes from MongoDB. More than ten minutes away is refused before any write. Damaged series are detected and repaired with `reset-series` | Tests compare stored state before and after a refusal, and repair a poisoned series |
| N4: purge leaves blocking scores | Purge pauses and drains first. A score that blocks a write is deleted only if its epoch is not the current one, after the claim is confirmed | Tests cover interrupted scoring, purge, recreation and later success, and keep current summaries |

The six contract corrections are also in: shutdown order, shared concurrency of one, typed errors, purge draining, dead-letter state per series, and a separate worker database client. The ownership check is now a majority write.

## Performance

One series filling the default 50 MiB quota with 10,000 tests × 103 reports. Same data, machine and standalone MongoDB 8.0.4.

| | Before | After |
|---|---:|---:|
| Load and score | 116.87 s | 2.46–3.05 s (4 runs) |
| Store | 1.17 s | 1.15–1.27 s |
| Peak heap | 76 MiB | 145–165 MiB |
| Digest of all scores | `cc4cbab3cba5c352` | `cc4cbab3cba5c352` |

"Before" was measured once. Smaller suites with 100 reports also gave identical digests: 500 tests went from 0.17 s to 0.14 s, and 2,000 tests from 0.63 s to 0.48 s. The gain costs about 80 MiB more heap.

## Checks

| Check | Result |
|---|---|
| Lint, type check, production build, `git diff --check` | Pass |
| Shared / web / upload tests | 229 / 14 / 84 pass |
| API tests on real MongoDB 8.0.4 | 227 pass, including 13 on real Redis 8.12.2 |
| Total | **554 pass**, up from 452. None fail or are skipped |
| Action bundle | Rebuild is byte-identical |
| Label-blind reference replay | 50 reports, 40 identities, 2,000 executions, 1,570 passes, 430 failures. Unchanged |
| Failover, three local nodes | Six elections during 104 uploads. No failed upload, nothing left pending, and scores equal to a full rebuild |
| Built worker with Redis down | Starts, logs the outage and keeps running |

One existing test changed: "refreshes an aged window" used to pass a time two days ahead, which N3 now forbids. It asserts that refusal and then moves the database clock instead. Its other assertions are the same.

### Live queue

The [13 live tests](../../apps/api/test/queue.integration.test.ts) passed in five consecutive runs and again in the full suite. On the first run 12 passed and one timed out. That was a mistake in the test: it moved the clock 15 days, but a score is due for refresh only when its oldest evidence passes 90 days. No application code had to change.

A separate run used the built API and worker as real processes and stopped the Redis server itself. It was run once.

| Step | Result |
|---|---|
| Upload over HTTP | 201, scored 33 ms later |
| Redis stopped, three uploads | 201 each, in 11–32 ms. All stayed pending and the worker kept running |
| Redis restarted empty | All three scored within 1.4 s, and the global limit of one was restored |
| Worker killed, two uploads, new worker | Both scored within 0.8 s of starting it |
| Series marked dead, one upload | Stayed pending. After `retry`, scored on the next pass, 28 s later |
| End state | 14 uploads, each counted exactly once. No failures left. No token or failure text in the logs |

Redis was the portable Windows build from the community project `redis-windows`, not from Redis itself. Its checksum matches the published release, and the project's public workflow compiles the official source. The files are unsigned and carry no build attestation. CI uses the official `redis:8.2` image instead.

**Not run**

- The CI workflow itself.
- `npm audit`. It needs an authorised environment and was not attempted.
- Atlas, Railway and hosted runners, as instructed.
- A network partition with a stale primary. The failover test used step-downs.

## Dependencies

`bullmq` ^6.9.1 and `ioredis` ^6.2.0 in `apps/api`. The lockfile gains 13 packages, and no existing version changed. ADR-001 had already chosen both.

## New stored data

Two collections, `scoring_failures` and `scoring_workers`, one index on `runs`, and two optional fields. Index initialisation adds them at first use. The new `runs` index is built on existing data and uses some of the 512 MB tier.

## Limitations

- A series that crashes the whole process records no failure and is delivered again. ADR-003 explains why.
- The worker's memory next to the API in one Railway service is unmeasured.
- With more than 100 pending series, one reconciliation cycle takes several passes.
- Poisoned series from before this change are found only when they next receive work.
- `HS-208-R2` was missing from the repository and was recovered from its session. See the note at its top.

## Verdict

Ready for independent HS-209-R1 review.
