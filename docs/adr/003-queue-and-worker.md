# ADR-003: Scoring queue and worker

**Status:** Accepted, 26 Dec 2026, after [independent verification](../reviews/hs-209-r5-verification.md) (HS-209, revised by HS-209-R2 and R4). Acceptance records the design. **It does not approve deployment** ([checklist](../operations/production-checklist.md)). HS-211A changed readiness and the process layout, and HS-211B-R1 replaced the ownership rules of [purge and reset](#purge-and-reset). **Those changes await independent verification**
**Date:** 24 Dec 2026
**Deciders:** RP
**Ticket:** HS-209, [HS-209-R2 remediation](../reviews/hs-209-r2-remediation.md)
**Related:** [ADR-001](001-stack.md) · [ADR-002](002-ingestion-and-data-model.md) · [ADR-005](005-scoring.md) · [HS-208-R2 review](../reviews/hs-208-r2-verification.md) · [Operating the worker](../operations/scoring-worker.md)

## Decision in brief

1. **MongoDB holds the work. Redis is a doorbell.** A run's `scoringPendingAt` marker is the durable request. A BullMQ job only says "look at this series now". Losing every job loses time, not work.
2. **A reconciler re-creates jobs from MongoDB.** It covers failed enqueues, a lost or restarted Redis, crashed processes and expired windows with one mechanism.
3. **Attempts and retries live in MongoDB, per series,** in `scoring_failures`. An attempt is registered before the work starts, so a crash is counted even if Redis forgets everything. BullMQ jobs run once and are removed whether they succeed or fail.
4. **The worker is its own process** and scores one job at a time across all worker processes.
5. **Scoring correctness never depends on the queue, a lease or a clock.** Generations, epochs and request revisions keep overlapping or repeated deliveries safe. The concurrency limit and the leases save effort; they do not protect data. [Purge and reset](#purge-and-reset) are the exception: they are maintenance and need the repository to themselves.

## Data flow

| Step | Where |
|---|---|
| 1. Authenticate and validate the upload | API |
| 2. Insert the run and its marker in one write. This is the commit point | API → MongoDB |
| 3. Try to add job `score-<uploadId>`, without waiting for it | API → Redis |
| 4. Return the normal 201 or 200, whatever happened in step 3 | API |
| 5. Take a job and look up its upload. A deleted or expired upload ends the job | Worker |
| 6. Stop here if nothing is pending, or the series is paused, backing off, dead or on lease to another worker | Worker |
| 7. Announce the repository, then register an attempt with a lease | Worker → MongoDB |
| 8. Claim a new generation, load history, score, and write summaries | Worker → MongoDB |
| 9. Confirm the claim, then clear only the markers whose request revision is unchanged and whose tests were all written | Worker → MongoDB |
| 10. Repeat for the rest of the series, up to 10 batches, then queue the remainder as a new job | Worker |
| 11. Close the attempt, then end the announcement | Worker → MongoDB |

Jobs contain IDs only: `{ kind: "score", uploadId }` or `{ kind: "refresh", repoId, seriesId }`. Reports, failure text, credentials and histories never enter Redis.

The API uses its own connection, with no offline queue and a 2-second limit per command. If the connection is not ready, dispatch fails at once and is logged as `scoring.enqueue_failed`.

## Requests

A pending run carries `scoringPendingAt` and a random `scoringRevision`. A batch remembers the revision of every run it read. The write that clears a marker names that revision, so MongoDB compares and clears in one step.

A series reset gives **every** retained run a new revision, pending or not, once before it deletes anything and once after. A worker that was suspended and wakes up later therefore clears nothing. It fails with `INCOMPLETE_ACKNOWLEDGEMENT` and the rebuild stays requested. A reset interrupted at any step leaves its requests in place and can be repeated.

Runs stored before revisions existed are matched by the absence of one.

## Job identity

| Job | ID |
|---|---|
| Score an upload | `score-<uploadId>` |
| Refresh a series | `refresh-<seriesId>` |
| Retry | The same ID plus `-r<attempt>` |

BullMQ ignores an add whose ID still exists, so repeated dispatches collapse while a job waits. Finished and failed jobs are removed immediately; a kept one would silently block its ID. A retry needs a separate ID because the failing job still holds the original while its retry is being scheduled.

## Failures

Errors are classified by type and code, never by message.

| Category | Examples | Retry delay | Dead after |
|---|---|---|---|
| `contention` | Claim superseded, write conflict, incomplete acknowledgement, lost lease | 1 s, doubling to 1 min | Never |
| `not_ready` | Clock skew | 30 s, doubling to 1 h | Never |
| `database` | Timeouts, elections, lost connections | 5 s, doubling to 15 min | 10 failures |
| `unexpected` | Anything unclassified | 5 s, doubling to 15 min | 5 failures |
| `crash` | The worker went silent during an attempt | 30 s, doubling to 15 min | 5 crashes |
| `validation` | MongoDB validator rejection | – | 1 failure |
| `corrupt` | Unreadable stored history, poisoned horizon | – | 1 failure |

Exponential delays have ±20 % jitter. Crashes, failures and contention are counted separately. A Redis outage is not a scoring failure and creates none.

**Dead-lettering is a series state, not a queue.** A dead series is skipped until an operator acts. Its markers stay, so nothing is lost before the runs themselves expire at 90 days. The [runbook](../operations/scoring-worker.md#recovery) covers recovery.

## Attempts

`scoring_failures` has one record per series and kind of work (`score` or `refresh`), because a successful score proves nothing about a failed refresh.

| Step | Write | Condition |
|---|---|---|
| Open | Store a new random token, the first piece of work and a 60-second lease | No other lease, not backing off, not dead. One atomic upsert, so one of many simultaneous workers wins |
| Renew | Extend the lease, every 10 s and before each further batch | Token matches |
| Succeed | Delete the record | Token matches |
| Fail | Count it, plan the retry or go dead, remove the token | Token matches |
| Stop before the first batch | Remove the token and keep any earlier failure | Token matches |
| Close an expired attempt | Count one crash, or nothing if its first piece of work is already done | Token matches and the lease has ended |

Only "open" can create a record. A worker that lost its token can neither revive a dead series, nor bring back a record that a purge or reset deleted, nor end its successor's lease. Dead is left only through `retry`, a reset or a purge, which delete the record and with it any attempt in progress.

The record of a crash therefore exists before the crash. The next delivery or reconciliation pass counts it, under any job ID and with or without Redis. While a lease runs, the reconciler skips that series, so a restarted worker serves every other series first. After five crashes the series is dead and costs one index seek per cycle.

What is not counted: a normal shutdown, a crash after the attempt's first upload was acknowledged, and work taken away by an operator. A shutdown that exceeds its deadline is counted, because it looks the same as a crash.

## Clocks

Every stored deadline, lease and expiry is computed inside MongoDB (`$$NOW`) and compared there. Uploads take their receipt time, marker and expiry from the same clock. The clocks of the API and worker hosts only measure durations.

- **An impossible deadline does not block.** A retry time or lease further ahead than any version would plan, plus ten minutes, was written with a wrong clock and counts as reached.
- **An implausible report does not block.** New uploads dated more than ten minutes ahead of MongoDB are refused with 400. One stored earlier is left out of selection, leaving its marker in place, while the rest of the series is scored. `status` counts them as `futureDatedUploads`. They become eligible when their time comes, or expire with their run.

## Reconciliation

One pass runs at worker start, on every Redis reconnection, and 30 seconds after the previous pass. While a dependency is down the delay doubles, up to 5 minutes. Each pass:

1. Checks that Redis is reachable and restores the global concurrency limit, which a flush removes.
2. Gives up to four pages of 250 legacy runs their `seriesId`.
3. Visits up to 100 pending series and dispatches each one's oldest upload.
4. Visits up to 100 series with scores and dispatches a refresh where one is due. If nothing has expired it visits 20.
5. Deletes scores found on the way whose series epoch no longer exists, up to 5,000 per pass.

Steps 3 and 4 seek one index entry per series and remember their position between passes. A dead, leased or backed-off series therefore costs one seek per cycle, however many uploads it has, and cannot hide the series after it. There are no collection scans. With more than 100 pending series, a full cycle takes several passes.

Step 5 cannot delete a valid score. Epochs are never reused, and the current epochs are read after the scores in a causally consistent session. Readers ignore obsolete scores meanwhile.

A refresh never clears upload markers. If uploads are also pending, scoring them refreshes their tests anyway. Read-time freshness (ADR-005) still hides expired labels if the worker is down.

## Worker

| Setting | Value | Reason |
|---|---|---|
| Concurrency | 1 per process and 1 globally | Upload scoring and refreshes share it, so they do not compete for one series |
| Job lock | 60 s, renewed every 30 s | A crashed worker's job is redelivered after at most about a minute and a half |
| Stalled deliveries | 3, then dropped | The reconciler adds the work again |
| MongoDB client | Its own; 60 s socket timeout, 5 connections | Longer than the API's 10 s because a large history is one long read |
| Heartbeat | Every 10 s in `scoring_workers`; stale after 60 s | Health checks, and draining before a purge |
| Attempt lease | 60 s, renewed every 10 s | Same limit as the heartbeat. Survives several lost renewals |
| Shutdown deadline | 45 s | Longer than the largest measured job |

**Shutdown order:** stop taking jobs, stop the reconciler and refresh scheduling, finish the current batch, close the worker, close Redis, close MongoDB. After the deadline the process exits with code 1. A forced exit at any point leaves markers in place, and the next claim fences off whatever was half-written.

**Readiness** (HS-211A). A heartbeat proves only that the process runs. The worker is ready when the database and queue answer, collections and indexes are initialized, BullMQ's loop runs, a reconciliation finished recently, and it is not stalled. Stalled means that work has been due for five minutes and no batch was scored. The time starts with the first pass that dispatches work. It ends when a batch is scored, or when complete sweeps of both pending uploads and expired scores found nothing to dispatch. One empty pass proves nothing: with exactly 100 pending series, every second pass is empty. Finished jobs do not count as progress, because a job that finds nothing to do finishes too. The time of the last pass and the last score are stored with the heartbeat, so `status` shows them.

**Startup** does not require Redis or MongoDB to be up. If BullMQ's own loop ends unexpectedly, the process exits with code 1 and its supervisor must restart it.

## Purge and reset

A purge or series reset is **maintenance** (decided for v1.0 in HS-211B-R1). It has the repository to itself: no scoring, no uploads and no second purge or reset. Nothing takes over automatically.

This replaces the HS-211A design, in which an operation held a 60-second lease and another command could take over once it ended. The [HS-211B review](../reviews/hs-211b-verification.md) showed three schedules in which a purge that woke up late, or an upload that overlapped one, left a stored run without its test names. Limiting each delete to what the command had seen was not enough, because an upload may *rely* on a name that existed before it.

### Who owns the repository

Both kinds of owner are recorded in the same `repos` document. Each is added by one conditional majority write, so they exclude each other without a transaction.

| Record | Added only if | Removed by |
|---|---|---|
| `scoringOperation`, the hold of a purge or reset | No other hold exists | Its own command when done, or an operator's recovery |
| `activeUploads`, one entry for each API process that is storing an upload | No hold exists | The upload when it ends, or a purge once that process no longer exists |

Both records name the machine and process that wrote them. **Neither expires.** A process can be suspended for any length of time, so silence never proves that it has stopped.

### Steps of an operation

1. **Hold.** From here on no upload is admitted, no worker starts on this repository, and no other operation begins.
2. **Drain.** Wait up to 90 seconds for three things: the scoring worker, uploads admitted earlier, and writes that the database server is still executing. The last matters because a write can outlive the process that sent it.
3. **If the drain fails,** release the hold. Nothing has been changed.
4. **Work.** Every page is deleted as described [below](#second-line-of-defence).
5. **Release** the hold. If the work failed, record `endedAt` and **keep** the hold.

The worker side of the drain is unchanged from HS-209. The worker writes which repository it is scoring and then reads the hold. The operator writes the hold and then reads the heartbeats. With majority writes and primary majority reads, one always sees the other.

### Recovery

An interrupted operation keeps the repository closed until an operator repeats it with `--recover <operation id>`. Recovery is allowed only if both conditions hold:

- **The earlier writer cannot continue.** It recorded its own end, or its process no longer exists on this machine. A suspended process still exists, so recovery is refused.
- **The new command completes the interrupted one.** A purge completes anything. A reset completes only a reset of the same series.

Recovery replaces the hold in one write that names the old operation, so only one of several attempts succeeds. It then drains again, which also waits for writes left by the dead process.

| Situation | Result |
|---|---|
| Another operation is running or suspended | `OPERATION_IN_PROGRESS`, with or without `--recover` |
| Its process has ended | `OPERATION_UNFINISHED`, with the ID to recover |
| Its process ran on another machine, or an older release started it | `OPERATION_IN_PROGRESS`. This command cannot tell whether it has ended |
| The ID given is not the present one | `OPERATION_NOT_FOUND` |
| An upload, worker or earlier write did not end in time | `UPLOADS_ACTIVE`, `WORKER_BUSY` or `WRITES_IN_PROGRESS`. Nothing was changed |
| Somebody removed the hold by hand | `OPERATION_LOST` at the next step |

### Uploads

All writes of an upload happen while it is admitted. During maintenance the API answers 503 with `Retry-After: 30`.

- **`stored` and `duplicate` promise that the run and all its test names exist.** Names are written first, the run second, and the names are checked again before the answer.
- **A retry repairs.** If a retained run lacks names, the retry restores them from the same report before it answers `duplicate`.
- **An upload that crashed** left either names only or a run with all its names. The next purge or reset removes its entry once the process is gone.

### Other writers

Earlier releases and other programs know neither record, and code cannot detect them. Purge, reset and migration therefore refuse to run without `--writers-stopped`, by which the operator confirms that the API, every worker and every other writer have been stopped. Writers of this release are still checked.

### Second line of defence

Should somebody remove a hold by hand while its command is suspended, the deletes still cannot reach newer data ([fence.ts](../../apps/api/src/db/fence.ts)). The command reads a page of up to 1,000 documents, confirms its hold with a majority write, and deletes exactly those documents by `_id` **and** by a random value that a recreated document does not share.

| Collection | Random value |
|---|---|
| `runs` | `_id`, new for every upload |
| `tests` | `incarnation`, new each time the document is created |
| `series_state`, `scores` | `epoch`, new for each life of a series |
| `scoring_failures` | `incarnation`, the token of the first attempt |

Rows stored before HS-211A have no `incarnation` and are matched by its absence. New rows always have one.

### Limits

- **Purge and reset stay disabled outside a local database.** A constant in the code enforces this ([destructive.ts](../../apps/api/src/db/destructive.ts)), not a setting. It also refuses when a local address leads to a server that names itself differently, as a tunnel does.
- **Recovery works only on the machine where the operation ran.** The same goes for clearing an upload whose process crashed. In a hosted setup the API runs elsewhere, so a crashed upload would block a purge for good. This must be solved before the constant is changed.
- **Reading the server's running writes** needs the `inprog` privilege on a server with access control.

**An operator's pause is separate** (`repos.scoringPausedAt`). An operation neither sets nor removes it, and `resume` does not end an operation.

## Reading the queue

`status` reads four Redis keys with plain commands and writes nothing. It works with a read-only account, or reports `denied`. Only the worker and the API configure the queue.

`SCORING_QUEUE_PREFIX` names every key and connection of one deployment. It must be the same for its API, worker and commands.

## Assumptions and guarantees

- **Deployment runs one worker.** More are safe but gain nothing under the global limit. After a Redis flush, two workers may overlap until the next pass restores it. Fencing makes that wasteful, not wrong.
- **No transactions.** The final ownership check is a majority *write* to `series_state`. A former primary cannot confirm it, so a stale read after failover cannot authorise clearing markers. A run whose clearing fails is scored again. Each state change above is one conditional write to one document.
- **At least once.** A crash between writing scores and clearing markers repeats the work and gives the same result.
- **Redis** must be 6.2 or newer with `maxmemory-policy noeviction`. Persistence is optional.

## Relation to earlier ADRs

- **ADR-001 says the worker runs inside the API process.** It is now a separate process, because one scoring job can hold the CPU for seconds and use over 150 MiB. HS-211A measured it and recommends **two Railway services**. One process would save about 70 MB while idle, but both together need more than the 512 MB of one service under load, and a crash or a long job in one would stop the other ([measurements](../reviews/hs-211a-production-preparation.md#4-local-resource-measurements), [settings](../operations/deployment.md)).
- **ADR-002 advised against a permanent sweep timer,** to let Railway sleep. A BullMQ worker already polls Redis while idle, so a 30-second pass does not change that. Letting the service sleep would mean stopping the worker, not the timer.

## Alternatives considered

| Option | Why not |
|---|---|
| BullMQ retries and its failed set | State would be lost with Redis, tied to one upload rather than the series, and retained IDs block re-adding |
| MongoDB polling only, without Redis | It would work at this scale. Redis gives immediate delivery and delayed retries, and ADR-001 already chose it |
| Outbox collection | The marker on the run already is one, in the same insert |
| BullMQ repeatable jobs for the sweep | The schedule itself would be lost with Redis |

## Consequences

**Easier:** Redis can be emptied at any time. Every recovery path is one code path. All pending and failed work can be seen in MongoDB.

**Harder:** a second process to run and watch. Local development needs Redis to see scores appear.

**Known limits**

- An interrupted purge or reset keeps the repository closed for uploads and scoring until an operator recovers it. This is intended.
- Each stored upload costs two more majority writes, to add and remove its entry.
- After the last due work is gone, `STALLED` clears only when a sweep that began afterwards ends. With many series that takes several passes.
- Older releases reject the new `incarnation` field on test names. After this release has stored uploads, releases from `382900f` to `9917c3a` can no longer accept any ([rollback](../operations/deployment.md#rollback)).
- Scoring writes one document per test. Atlas Free throttles above 100 operations per second, so 2,000 tests could take about 20 seconds there instead of under 3. This is an estimate.
- A series that takes the worker down does so up to five times, over roughly twelve minutes, before it is set aside. Others are served in between.
- A dead record expires 97 days after its last change. By then every run it concerned has expired too.

**Revisit if:** the backlog regularly exceeds 100 series, one worker cannot keep up, or the API runs more than one replica.
