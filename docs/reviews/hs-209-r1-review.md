# HS-209-R1 independent queue and worker review

24 December 2026 · Local working tree on `382900f` · Review only

**NO-GO for HS-210 on the current scoring contract.** A completed reset can silently lose its rebuild request. Purged evidence can still determine a current label, even when all new work has finished. A dashboard using the available roll-up directly would also authorize quarantine while newer evidence is waiting. These are reproducible scoring failures. The Redis, capacity and hosting checks below are separate deployment gates.

| Decision | Required evidence to change it |
| --- | --- |
| Start HS-210 against current scores | Close R1–R3. Prove that a reset survives late acknowledgements and failures, and that list, rank, detail and quarantine decisions exclude obsolete epochs and distinguish unprocessed evidence. A tested shared query contract is sufficient before UI work. |
| Deploy the worker | Also bound crash recovery, address clock and operations risks, test the upgrade path and pass live queue, failover and combined resource checks. |

No P0 found. P1 covers incorrect decisions, lost work or sustained loss of processing. P2 covers bounded operational risks and policy gaps. P3 covers hardening. Priorities and release gates are separate.

## Scope and evidence

I reviewed the [implementation report](hs-209-implementation.md), [ADR-003](../adr/003-queue-and-worker.md), [HS-208-R2](hs-208-r2-verification.md), [runbook](../operations/scoring-worker.md), scoring rules, queue, ingestion handoff, worker, administration and corresponding tests. References below are working-tree lines relative to `apps/api/src/` unless a different root is shown. BullMQ paths are relative to `node_modules/bullmq/dist/cjs/`.

**130 targeted tests passed** on Node 24.12.0 with a disposable standalone MongoDB 8.0.4. Five selected shared tests passed and 29 were outside the filter. All 125 tests in seven API files passed. Reproduction from the repository root with built shared packages and `MONGODB_TEST_URI` set to a dedicated loopback standalone instance follows.

```powershell
node node_modules/vitest/vitest.mjs run packages/shared/test/scoring/score.test.ts -t "partial workflow reruns"
node node_modules/vitest/vitest.mjs run apps/api/test/queue.test.ts apps/api/test/failures.test.ts apps/api/test/admin-scoring.integration.test.ts apps/api/test/scoring-corrections.integration.test.ts apps/api/test/scoring-worker.integration.test.ts apps/api/test/worker-runtime.integration.test.ts apps/api/test/scoring.integration.test.ts --testTimeout=30000
```

Independent runtime coverage included a closed Redis port, process termination, real MongoDB writes and an in-memory queue. No trusted local Redis, Docker runtime or installed WSL distribution was available. I left the unsigned build unused. Live restart, stalls, cross-process concurrency and election results in the implementation report remain author-reported. I did not repeat the 554-test suite, access hosted services or held-out data, or run the outstanding online audit.

The additional cases below ran as temporary Node probes with `--import tsx`, using `apps/api/test/scoring-fixture.ts:18–50`, fresh databases, actual processor and reconciliation methods, and `MemoryQueue`. Driver hooks delayed specific calls or simulated interruption. The probes ran from standard input and added no project files. The disposable instance and data were removed. These regression recipes are separate from the test count.

## N1–N4

| Correction | Independent verdict |
| --- | --- |
| N1 · Matrix reruns | **Original case fixed.** Earlier legs of the same run survive a partial rerun. Broken, flaky and stale peers behave as tested. The broader higher-run-ID rule has a policy edge in R6. See `packages/shared/src/scoring/score.ts:123–170` and `packages/shared/test/scoring/score.test.ts:132–177`. |
| N2 · History loading | **Correct on compared inputs.** The two paths share repository, series, time and identity constraints. Both preserve warnings, file proof, suite errors, outcomes and duration, omit failure text, then call the same selector. Incomplete histories suppress evidence. Resource trade-offs appear below. See `scoring/load.ts:55–116,132–161` and `apps/api/test/scoring-corrections.integration.test.ts:27–80`. |
| N3 · Persistent horizon | **Fixed for scoring claims.** MongoDB supplies time. Invalid or more than ten minutes of skew is refused before a write. Generation orders writers, the horizon stays monotone and a poisoned row requires reset. The ±11-minute and +200-day cases passed. Other timestamps remain vulnerable in R5. See `scoring/context.ts:57–96` and `apps/api/test/scoring-corrections.integration.test.ts:82–124`. |
| N4 · Purge and recreation | **Partial.** Drain, timeout, first-generation sweep and duplicate-key recovery passed. Cleanup targets observed obsolete epochs after majority confirmation, preserving newer rows. A late noncolliding orphan can still win a read, and late failure bookkeeping can block recreation. See R1–R3 and `apps/api/test/scoring-corrections.integration.test.ts:126–230`. |

## Dashboard blockers

### R1 · P1 · A resumed worker can erase a reset

`scoring/activity.ts:7–12,74–87`, `scoring/recovery.ts:8–19`, `scoring/load.ts:176–185`, `scoring/store.ts:85–89,112–120`

1. Ingest one test. Run the processor and hold the final `runs.updateMany` that unsets `scoringPendingAt`, after confirmation succeeded.
2. Set this worker's heartbeat to 61 seconds ago to model a suspended process. Run `resetSeries` for the same repository and series. It preserves the already-pending run and deletes one score.
3. Release the original acknowledgement. The worker returned `scored`. MongoDB had **one retained run, zero pending markers and zero scores**. A reconciliation pass scanned zero series.

The coverage check still matches because reset retains IDs and result keys. Protect each request with a revision captured alongside the run ID. Reset must rotate it on **every** retained run, including those already pending. Match the captured revision in the acknowledgement write. Another state read would leave the same race. Require a stale acknowledgement to leave the rebuild actionable and verify that a subsequent pass produces the score.

### R2 · P1 · Purged or unprocessed evidence can decide quarantine

`scoring/store.ts:38–72,92–112`, `db/storage.ts:58–76`, `scoring/service.ts:23–28`, `packages/shared/src/scoring/score.ts:136–170`

**Purged epoch.** Extend the interrupted-purge test at `apps/api/test/scoring-corrections.integration.test.ts:126–167`. Load four Linux reports containing A and B, two failures then two passes on one SHA. Pause the old score bulk write. Purge, recreate and score only A. Release the old unordered write and simulate death before confirmation. A collided with code 11000 while B inserted. Score A alone again. The old B survived with no pending or refresh work. Then report B on Windows with an execution time one minute earlier than old B. B is now in the current registry too. Rolling up both B rows gave **flaky, quarantine eligible**. Excluding the old epoch gave **unknown, ineligible**. The existing recovery test reports B again in the original series, triggering cleanup that this sequence avoids.

**Pending evidence.** Score four Linux reports with the same failure pattern. Accept one newer Windows pass and withhold processing. The stored roll-up remained **flaky, eligible** with one pending run. Processing it changed the answer to **unknown, ineligible**. Age checks alone cannot detect a missing variant.

This is a demonstrated limitation of the storage and reader contract. No deployed dashboard endpoint was exercised. Require a shared, repository-scoped read path that verifies each row against the current series epoch, excludes missing state and accounts for relevant pending runs across the comparison scope, including variants without scores. Return a pending or historical result without current quarantine authority while rebuilding. Apply it before ranking, counting or paginating. Use a consistent read or revalidate across concurrent changes. Generations may legitimately differ across tests. Keep exact-epoch cleanup and add a bounded orphan sweep for rows that never collide.

### R3 · P1 · Failure updates can undo recovery or revive a dead series

`scoring/processor.ts:69–87,110–126,138–157`, `scoring/failures.ts:26–39,45–67`, `scoring/recovery.ts:13–24`, `db/indexes.ts:39–48`

- Poison a claimed horizon by one day. Hold `scoring_failures.replaceOne` during processing. Activity has already ended, so reset succeeds. Release the write. The reconciler saw **one dead series, zero dispatches**, despite zero state rows and one pending run. This case needed no expired heartbeat. Purge deletes the same failure key and is exposed to the same ordering.
- Hold an older worker's confirmation. Set a rejecting score validator in the test database and run a second processor on the same upload. It wrote `DOCUMENT_REJECTED` and went dead. Release the older confirmation. Its real `CLAIM_SUPERSEDED` changed the record to **retrying** without operator action.
- Set a retry due and call `stop()` before processing. The processor returned `continued` with zero batches, retained the marker and deleted the failure record. Successful score work also clears refresh debt without establishing that the failing test was refreshed.

Keep activity announced through durable accounting. Fence success and failure by incarnation and attempt using an atomic conditional transition. A stale writer must be unable to upsert after reset. Preserve dead status until authorized recovery, and clear only debt resolved by actual work. Test all three orders, plus a delayed retry racing an ordinary reconciliation job.

## Queue correctness, retries and freshness

| Invariant | Verdict and evidence |
| --- | --- |
| Durable handoff | **Pass within retention.** One majority insert includes the upload and marker. Dispatch follows commit, errors are caught, and duplicate uploads reuse the stored result. Redis can disappear without erasing the request. See `db/ingest-store.ts:15–32,56–58`, `ingest/service.ts:92–116`, `queue/dispatcher.ts:32–47,62–68`. |
| Restart and duplication | **Pass in MongoDB and queue-double tests.** Emptying the queue and ticking restored jobs. Duplicates do not append evidence. An idle delivery avoids claiming. Lower generations cannot replace a newer row in the same epoch. Captured IDs and set coverage protect against incomplete batches, subject to R1–R2. See `scoring/processor.ts:69–80`, `scoring/store.ts:38–47,99–120`, `apps/api/test/scoring-worker.integration.test.ts:44–75,223–263` and `apps/api/test/scoring.integration.test.ts:225–252`. |
| Backoff and fairness | **Conditional.** Ordinary retries have distinct IDs. Both paths recheck MongoDB deadlines or dead status. The base ID and retry can coexist. One oldest marker per series and advancing pages of 100 get past backed-off series. Refresh has its own page. The 30-second interval starts after a pass and failure backoff reaches five minutes. There is no fixed latency guarantee for many pages, repeated restarts or sustained queue traffic. See R3–R5, `scoring/jobs.ts:19–25`, `scoring/reconcile.ts:7–12,85–111,126–196`, `apps/api/test/scoring-worker.integration.test.ts:264–302,357–395`. |
| Concurrency | **As documented, eventual.** One local job. Queue preparation reasserts global one. Startup and Redis loss can leave a gap before a successful pass. The live test waits for that pass before sending work. Test two workers with jobs already waiting during recovery. See `worker-runtime.ts:78–92,116`, `queue/dispatcher.ts:55–68`, `apps/api/test/queue.integration.test.ts:74–80,169–185`. |
| Shutdown | **Pending work survives normal stop and tested kill.** Stop leaves subsequent batches marked. Drain pauses consumption, stops reconciliation, waits for active work and closes clients. A timeout forces exit. R3 covers lost retry accounting. Live shutdown with an active BullMQ lock remains unverified here. See `worker-runtime.ts:119–157`, `worker.ts:19–23`, `apps/api/test/worker-runtime.integration.test.ts:78–116`. |

**Freshness passes for elapsed time.** With no scheduler, a flaky score was still current exactly 14 days after `windowTo` and unknown one millisecond later. With one observation 89 days old and recent evidence, the same transition occurred at `staleAfter + 1 ms`, well inside 14 days of the latest pass. Use trusted current time on reads. Never serve the persisted classification alone.

The 90-day observation window and database TTL serve different purposes. The oldest selected observation, or an earlier conflict witness, determines when a recalculation is due. Score expiry normally follows the newest eligible observation by 90 days. Runs expire from receipt. The scheduler finds due windows and reloads up to 2,000 keys per batch without acknowledging uploads. Day 14 alone does not schedule recomputation. A stopped scheduler cannot prolong an aged label through `rollUpStored`. R2 explains why newer unprocessed work and epoch validity need additional checks. See `scoring/store.ts:15–19`, `scoring/load.ts:55–59,192–201`, `scoring/reconcile.ts:146–167`, `db/ingest-store.ts:29` and `packages/shared/src/scoring/score.ts:123–170`.

### R4 · P1 · BullMQ bounds one job, while a crashing series can recur indefinitely

**Source trace, BullMQ 6.9.1.** The lock lasts 60 seconds, stall checks run every 30 seconds and `maxStalledCount` is three. For ordinary jobs the fourth detected stall sets a deferred failure. On pickup BullMQ can fail the job before the application processor runs. The application logs stalls. Its catch block cannot account for a dead process or a failure before processor entry. One attempt and immediate removal on failure free the ID. The next reconciliation can add it with fresh counters. A different upload ID, retry suffix or lost Redis state also bypasses that job's count. A sole worker must restart for stall checks to resume.

References — `worker-runtime.ts:67–92`, `queue/dispatcher.ts:62–68`, `scoring/jobs.ts:19–25`, `scoring/processor.ts:81–87,138–158`, `scoring/reconcile.ts:129–141,182–190`, BullMQ `commands/moveStalledJobsToWait-9.lua:75,96–102`, `classes/worker.js:587–591,620–623` and `classes/job.js:477–481,511`.

**Reproduced at the MongoDB boundary.** Insert one upload, tick, and give the job to a fresh Node child running `ScoringProcessor.process`. In the child intercept the first scores bulk write and call `process.exit(73)`. After each exit discard the queue entry with `MemoryQueue.lose()` to model removal or loss. Repeat five times. All five children exited 73, generations advanced 1 through 5, one marker remained and failure count stayed zero. Tick six dispatched the identical ID. The exits were real. The probe simulated removal directly and did not run the stall timer. The existing one-crash test at `apps/api/test/queue.integration.test.ts:186–202` does not exercise exhaustion.

**Minimum safeguard before deployment.** Use existing MongoDB for a per-series attempt token and server-timed lease, persisted before expensive work. Renew only for the active owner. Atomically charge an expired, unfinished attempt once, apply bounded backoff and eventually dead-letter across all job IDs. Require ownership for completion or failure, invalidate on reset and avoid charging a clean release or work already acknowledged. Reuse the existing retry command. Test repeated child deaths with a healthy second repository, both with retained Redis and after state loss. A stale owner must not clear its successor's lease. No additional service is needed.

### R5 · P1 · Host clocks can delay scoring beyond retention

`scoring/failures.ts:45–55`, `scoring/processor.ts:71–75,154–156`, `scoring/reconcile.ts:183–188`, `ingest/service.ts:68–69,83–84`, `packages/shared/src/ingest/contract.ts:85–87`, `scoring/load.ts:176–185`

- Advance only the Node clock by 200 days while recording a contention failure. Restore it before the next tick. A roughly one-second deferral became **200 days**. Both reconciler and processor deferred the marker beyond its ordinary lifetime.
- Advance the API and fixture execution clock together by 200 days for one upload. Restore it and upload a valid test. Both were stored. Processing the second hit `FUTURE_EVIDENCE` on the shared batch. Two runs stayed pending even though the stored scoring horizon was correct.

Base persisted deadlines, expiration and due checks on database time. Detect impossible existing deadlines. Validate extreme admission skew against trusted time or isolate implausibly future runs so eligible work progresses. Preserve the ordinary near-future tolerance. Repeat with negative skew and clock correction. This concerns availability outside N3's horizon fix.

### R6 · P2 · An older rerun can restore a retired matrix leg

`packages/shared/src/scoring/score.ts:125–131,146–170`, `docs/adr/005-scoring.md:241–243`

Using the shared test's snapshot pattern, give retired Linux run 101 three failures in ten same-SHA observations and replacement Linux run 102 forty passes. Roll-up was stable with one historical leg. Add a later Windows attempt 2 of run 100 with forty passes. The unchanged retired leg became current and determined **flaky, eligible**. This follows the documented higher-ID rule. Confirm that policy before presenting the result as current. If retirement should persist, retain the latest applicable matrix cohort alongside the rerun and test runs 100/101/102 together.

## Administrative safety

**Conditional pass for one operator and a responsive worker.** Repository-scoped retry, series reset, pause, resume, refusal of unconfirmed remote MongoDB commands and credential redaction passed. Bulk retry removes dead records only. Explicit retry also cancels backoff. Neither creates a missing marker. Reset retains runs. Purge requires stopped uploads, preserves a prior manual pause and leaves scoring paused on partial failure. An ordinary pause stops new work without waiting for drain. See `admin/scoring.ts:42–91`, `scoring/recovery.ts:8–25`, `db/storage.ts:51–78`, `apps/api/test/admin-scoring.integration.test.ts:36–83` and `docs/operations/scoring-worker.md:91–100`. R1–R3 limit the recovery guarantee.

| Finding | Reproduction and regression target |
| --- | --- |
| **R7 · P2 · Overlapping operations share a pause** | `scoring/activity.ts:61–87`. Hold two nested `withPausedScoring` calls for one repository. Let the first finish while the second is held. A real `WorkerActivity.begin` returned true inside the second operation. Serialize destructive operations with an owner token, distinguish manual pauses and prevent an unrelated resume. Test concurrent reset and purge plus failure of the second operation. |
| **R8 · P2 · Status changes Redis configuration** | `admin/scoring.ts:16–26,47–58`, `queue/dispatcher.ts:55–59`. Source trace shows status calls `prepare()`, which sets global concurrency to one. The confirmation check examines only MongoDB hosts. Separate read-only queue inspection from worker configuration. Verify a nondefault concurrency setting survives status and handle a read-only Redis account. |
| **R9 · P2 · Live tests reach beyond their test prefix** | `apps/api/test/queue.integration.test.ts:30–34,67–71,157–165,231–235`, `docs/operations/scoring-worker.md:33`. Logical database 9 does not scope `CLIENT KILL TYPE normal SKIPME yes`. The child-process case also deletes keys under the standard prefix. Run only on a disposable dedicated instance. Target owned connections, propagate a unique child prefix and assert that an unrelated sentinel connection and keys survive. Source review only. |
| **R10 · P3 · Log fields accept arbitrary names** | `log.ts:11–16`, `scoring/processor.ts:148–152`, `worker-runtime.ts:90`. Driver-message and command redaction tests passed. Injecting a bulk-write error with a sentinel in its name and a separate private message logged the name alone. No actual credential disclosure observed. Allowlist class names and validate stalled IDs before logging. Keep workflow, branch and job metadata in authorized CLI output only. |
| **R11 · P3 · Failure listing silently stops at 200** | `admin/scoring.ts:64–75`. A sorted, limited query offers no continuation. Seed 201 failures and require a visible truncation flag and cursor so operators can find the last series without bulk retry. Source review only. |

## Resource measurements and deployment prerequisites

### R12 · P2 · Large-history speed comes with memory and scan costs

`scoring/load.ts:15–18,42–47,55–71,132–161,176–201`, `db/indexes.ts:166–170`

**Equivalence.** Use 104 keys and 14 reports. Put 64 and 40 disjoint keys in the first two reports, vary membership and pass/fail outcomes in the rest, and cancel one. Reuse the same claim and change only pending markers to select the combined or two smaller groups. All **104 of 104** serialized summaries matched. Existing tests also exercise late source conflicts and fail-closed truncation at `apps/api/test/scoring.integration.test.ts:428–454`.

**Independent large run.** Ingest one 10,000-test passing fixture, clone it with unique run IDs and object IDs to 103 reports, then score one batch in a fresh Node child. Sample process memory every 10 ms and check maximum RSS. Each source report was approximately 489 KB. Both runs produced 10,000 summaries and cleared the selected markers.

| Pending reports | Load and score | Store including acknowledgement | Peak heap | Peak RSS |
| --- | ---: | ---: | ---: | ---: |
| 1 | 2.51 s | 1.32 s | 150 MiB | 313 MiB |
| 50 | 6.82 s | 7.87 s | 149 MiB | 311 MiB |

Single local observations, with an initial RSS of 84–85 MiB. No running HTTP load or live Redis was included. The light case supports the reported optimized time. The 116.87-second prior loader and 76 MiB prior heap are from the [author's benchmark](hs-209-implementation.md#performance). Neither the speed ratio nor a production memory ceiling was independently established.

**Sparse case.** Add 1,000 unrelated reports to a single 65-key report in the same series and examine `historyCursor(...).explain("executionStats")`. At 64 keys MongoDB examined 65 index keys and one document. At 65 it examined **1,001 keys and 1,001 documents**. Both returned one report. The byte budget charges returned BSON. It does not cap database work, converted objects or RSS. Oversized groups can be rescanned. Benchmark sparse, dense, hash-heavy, custom-quota and repeated 2,000-key refresh batches under concurrent ingestion before changing thresholds.

### R13 · P2 · A legacy index can prevent initialization

`docs/plans/hs-207-scoring.md:411`, `db/indexes.ts:167,179–192`, `ingest/service.ts:41–46,61–65`, `worker-runtime.ts:47–52,67–70`

Create the earlier planned `series_recent` index on `{repoId:1, variant:1, workflow:1, job:1, executedAt:-1}` in an empty test database. Running `createIndexInitializer(db)()` failed with MongoDB **code 86** because the requested key now uses `seriesId`. This is conditional on that index existing. No hosted index inventory was accessed. Check exact names and key patterns before rollout. Prefer a versioned name with matching query hints or an explicit migration tested on old and clean databases. Check build duration against the ten-second limit.

### R14 · P2 · Readiness can outlive useful progress

`app.ts:55–77`, `mongo-readiness.ts:3–6`, `worker-runtime.ts:49–52,86–116`, `scoring/status.ts:6–25`

The API can accept uploads during a queue outage, so MongoDB-only readiness is appropriate. A ping cannot detect R13. Worker readiness combines heartbeat success, producer connectivity and a running consumer loop. It does not require successful index setup, a recent reconciliation or evidence of consumption. A live heartbeat alone cannot establish queue progress. Inject persistent index failure with available Redis and verify separate degraded status, last successful pass age, stalled jobs, oldest pending age and dead-series alerts. Keep liveness independent of transient dependency outages. This readiness gap is source-derived.

### Deployment checklist

Treat the budgets in `docs/adr/001-stack.md:41–42,70–72,96` as planning assumptions. Current hosted limits and prices were outside this review.

- **Memory and lifecycle.** A scorer using 313 MiB of RSS leaves limited room under the recorded 0.5 GB service assumption. Measure aggregate peak RSS including API parsing, Redis clients, deployment overlap and restart headroom. The API start command launches only the API. Supervise the worker separately, forward termination to both processes and allow for 10-second API and 45-second worker shutdown deadlines. Check sleep and idle polling behavior. See `apps/api/package.json:12–13`, `server.ts:48–69`, `worker.ts:18–28`, `worker-runtime.ts:13,119–157`.
- **Connections.** Budget MongoDB pool maxima of 12 API and 5 worker per server, plus monitoring, administrative clients and overlap. Expect roughly four Redis connections for one API and one worker including the worker's blocking connection, excluding CLI and tests. Confirm counts under reconnection. See `server.ts:11–21`, `worker.ts:12–18`, `worker-runtime.ts:56–60,78–85`, `queue/dispatcher.ts:32–38,90–96` and BullMQ `utils/create-backend.js:42–59`.
- **MongoDB space.** The large fixture reported 61.7 MB data and 18.5–20.1 MB indexes via database statistics. The 50 MiB repository quota counts runs and registry only. The 400,000,000-byte ingestion guard caches data plus indexes for 30 seconds. Further score writes, non-expiring series state, index builds and delayed TTL cleanup need headroom. Monitor growth by series and repository. See `db/collections.ts:8–12`, `db/storage.ts:19–32`, `ingest/limits.ts:19–39`, `db/indexes.ts:143–175`.
- **Redis limits and access.** Use a private authenticated endpoint, verified TLS across trust boundaries, separate environments and scoped credentials. Configuration accepts both plaintext and TLS URLs. Test the required queue commands with the deployment ACL. Use `noeviction` and alert before capacity. Completed and failed jobs are removed immediately, while waiting, delayed, active and event data still consume space. The default event stream target is approximately 10,000 entries. Test write rejection and recovery with the official isolated CI image. See `config.ts:23–29`, `queue/dispatcher.ts:62–72`, BullMQ `classes/queue.js:78–82` and `.github/workflows/ci.yml:23–28`.
- **Release verification.** Run live queue loss, stall exhaustion, delayed-retry races, restart with a backlog and replica step-down during confirmation. Complete the outstanding dependency audit only in an authorized environment. None of these deployment checks alone drives the HS-210 decision.
