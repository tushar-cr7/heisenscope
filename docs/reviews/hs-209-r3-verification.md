# HS-209-R3 targeted verification

26 December 2026 · Uncommitted working tree on `382900f` · Independent review only

**NO-GO for HS-210 against the current read service.** I reproduced a false quarantine decision during normal first-time scoring of a new variant. I also observed a pending upload disappear from the answer and a retired flaky matrix leg become current again. Each case changes the labels and counts HS-210 would display. Live Redis, hosted capacity and the suspended administrative command are separate deployment gates.

**ADR-003 recommendation — retain Proposed for one focused correction.** Keep the MongoDB request, lease and retry design. Before acceptance, close the read races below and narrow the ownership guarantees in [ADR-003](../adr/003-queue-and-worker.md) lines 15, 137–144 and 183. The matrix correction belongs to [ADR-005](../adr/005-scoring.md) lines 237–260. No queue redesign or new service is needed.

## R1–R9 results

I compared the [original counterexamples](hs-209-r1-review.md) with the [R2 remediation](hs-209-r2-remediation.md), updated decisions, implementation and focused tests. Source references below are relative to `apps/api/src/` unless otherwise indicated.

| Finding | Verdict | Evidence |
| --- | --- | --- |
| R1 · Reset acknowledgements | Pass | The revision rotates on every retained run before and after deletion. Both stale acknowledgement schedules were rejected and rebuilding succeeded. Legacy requests also passed. `scoring/recovery.ts:8–26`, `scoring/load.ts:205–212`, `scoring/store.ts:112–122`. |
| R2 · Authoritative reads | **Partial** | The noncolliding purge orphan was excluded and swept. Stationary pending variants withheld the label. Two concurrent schedules still returned unsupported eligibility, detailed in A and B. `scoring/read.ts:110–158,216–258`, `scoring/reconcile.ts:160–205`. |
| R3 · Failure accounting | Pass | Late failure after reset or purge, contention after a dead letter, zero-batch stop and cross-kind settlement regressions passed. Token-matched settlement cannot recreate a removed record. `scoring/attempts.ts:40–86`, `scoring/processor.ts:92–131`. |
| R4 · Crash loops | Pass at the durable boundary | In both queue simulations, five actual child exits during score writes led to five crash charges and one dead series. Healthy work proceeded, concurrent expiry checks counted once and operator retry recovered. Lease expiry was accelerated. `scoring/attempts.ts:89–110`, `scoring/failures.ts:17–39`, `apps/api/test/scoring-recovery.integration.test.ts:256–336`. |
| R5 · Clock skew | Pass | ±200-day host drift, impossible stored deadlines and future reports were covered. MongoDB supplies admission time and retry timing. Eligible work passed the isolated future reports. `ingest/service.ts:71–73,87–93`, `scoring/context.ts:60–77`, `scoring/attempts.ts:13–28,42–48`. |
| R6 · Retired matrix legs | **Partial** | The original 100/101/102 sequence and partial reruns passed. The full persistence path loses cohort membership at the observation cap. See C. `scoring/load.ts:128–157`, `packages/shared/src/scoring/score.ts:135–174`. |
| R7 · Administrative ownership | Pass for ordinary operations | Simultaneous claims, interrupted takeover, owner-only release and independent manual pause passed. A suspended destructive command remains a production blocker. See D. `scoring/activity.ts:68–139`. |
| R8 · Queue inspection | Pass at command level | Status uses two LLEN, one ZCARD and one HGET after connection setup. The stand-in recorded no queue writes. Concurrency 7 and missing configuration stayed unchanged. `admin/scoring.ts:42–45`, `queue/inspect.ts:14–31`. |
| R9 · Redis test isolation | Pass by source and stand-in only | Empty loopback instance required, random prefixes propagated to children, scoped key scans and client-ID selection. Standard-prefix sentinels are deliberately planted and removed on the disposable instance. Live behavior remains unverified. `apps/api/test/redis.ts:8–83`, `apps/api/test/queue.integration.test.ts:41–73,162–170,255–272`. |

## Confirmed dashboard defects

### A · P1 · First scoring of a new variant can evade both checks

`scoring/read.ts:138–158,189–193,229–234,252–258`

1. With `scoringFixture`, upload four Linux reports for A on one SHA, two failures then two passes. Score Linux. Accept a newer Windows pass for A before starting the read. Windows has no state yet.
2. Wrap the reader's first `serverClock.read` once. Restore the original method, await `scorePendingSeries` for Windows, then return the real database time. This schedules an ordinary worker completion between the initial revisions and pending query, without forging timestamps.
3. Compare the list, detail and `{ classification: "flaky", limit: 1 }` queries in fresh fixtures. All three reproduced the error.

| Read | Pending uploads | Status and classification | Eligible count | Flaky filter |
| --- | ---: | --- | ---: | --- |
| Before scoring | 1 | pending / unknown | 0 | Empty |
| Interleaved | 0 | **current / flaky** | **1** | A |
| Immediately repeated | 0 | current / unknown | 0 | Empty |

The marker is already cleared. The Windows score fails the initial epoch lookup. Its series never enters the set checked for changes. The final comparison detects removed epochs and changes to accepted rows, but misses the new series. **There was no instant during the request when the returned eligibility was valid.**

Compare additions as well as removals and modifications in the revision sets. Retry before returning any page, then withhold authority on repeated uncertainty. A repository-wide retry for an unmapped addition is sufficient for v1. Add the three schedules above alongside `apps/api/test/scoring-read.integration.test.ts:193–243`.

### B · P1 · Losing one representative hides other pending uploads

`scoring/read.ts:110–133,216–223`

The pending query groups by series, then looks up one run per group to recover its branch and scope. I seeded an old pending Windows report, four scored Linux reports as above and a newer pending Windows pass. After grouping, I simulated TTL removal of the expired first Windows run before the context fetch. No series revision changed. I removed only the representative, using the disposable fixture. The TTL monitor itself was not timed.

The first read reported two pending uploads. The interleaved read reported **zero, current flaky, eligible** while MongoDB still held one relevant marker. The next read correctly reported one pending and withheld eligibility.

Filter by repository and branch during grouping and return the scope fields in the same operation, or retry and fail closed if any group loses its representative. Include `repoId` explicitly on any second lookup. Assert that the surviving marker blocks classification and counts throughout.

### C · P1 · The 100-execution cap can restore a retired flaky variant

`packages/shared/src/scoring/evidence.ts:161–166`, `scoring/load.ts:128–157`, `packages/shared/src/scoring/score.ts:137–157`

On one test and SHA, score Linux runs 98–101 with two failures then two passes. Score a replacement variant passing run 102. In the replacement variant ingest later passes from run 100, attempt 2, with distinct upload keys. Drain all batches after 99 passes and again after the 100th.

| Later passes | Stored newest run of replacement | Authoritative answer |
| ---: | ---: | --- |
| 99 | 102 | stable, ineligible |
| 100 | 100 | **flaky, eligible**, decided by retired Linux 101 |

No markers remained. The same transition occurred with distinct attempt numbers. The selector takes the last 100 by execution time before the loader computes the highest run ID. Run 102 remains eligible and retained but vanishes from cohort selection. The shared rerun tests supply precomputed coordinates and miss this boundary.

Compute cohort coordinates from all eligible, conflict-resolved observations within retention before limiting the statistical window. Keep the 100-execution model unchanged. Add an ingestion-to-reader regression at 99, 100 and 101 later executions.

## HS-210 read-service contract

**Verdict — the interface is suitable, but its authority guarantee fails A–C.** After correction, consume only [readTestScores](../../apps/api/src/scoring/read.ts) for lists, details, badges, counts and eligibility. Do not query raw scores or use `rollUpStored` directly.

```ts
readTestScores(db: Db, repoId: ObjectId, query: ScoreQuery): Promise<ScoreReport | null>
```

- **Caller.** Authenticate and authorize repository access in the API before lookup. Resolve the authorized MongoDB `ObjectId` server-side. Validate external parameters and convert test keys to BSON `Binary`. The service performs data scoping only. An unknown repository returns `null`. Scores and state are repository-scoped. Pending contexts use IDs obtained from the scoped query, with the second lookup caveat in B.
- **Query.** Required `branch: string`. Optional `tests: Binary[]` up to 200, `status: ScoreStatus`, `classification: Classification`, integer `limit` from 1 to 200 defaulting to 50, and opaque `after: string` from the previous `next`. Invalid size, excessive keys or malformed cursor throw `RangeError`.
- **Result.** `asOf: Date`, branch-wide eligible `pendingUploads`, `counts` by status plus total, current-only `classifications`, numeric `quarantineEligible`, `items: TestStanding[]` and `next: string | null`. Totals cover the branch or requested keys before filters and pagination. They count test-and-scope standings. The same key can recur across workflows or jobs. Scope separates branch, workflow path and call site or legacy name, and job. Variants combine within it.
- **Coverage.** Lists enumerate valid scored groups. They do not enumerate every never-scored test. Explicit keys add per-series explanations and a single null-scope fallback for an otherwise unanswered key, conservatively pending if the branch has waiting work. Filters and paging still apply.
- **Decision fields.** Use the top-level item’s `status`, `classification`, `reason`, `score` and boolean `quarantineEligible`. Only `current` can carry authority, including a legitimate unknown classification. `pending` covers waiting or uncertain work, `incomplete` covers truncation or run-order conflict, `historical` covers stale evidence and `unavailable` covers missing valid data or a purge. All four withhold the decision with unknown, null score and false eligibility. Treat `previous`, `historicalFlaky`, `series` and explanations as context only, even when an individual series has `current: true`. Item `pendingUploads` and `pendingSince` describe the affected scope when known.
- **Ordering.** The service computes validity before totals, filters and paging. Classification filters match current rows only. Status order is current, pending, incomplete, historical, unavailable, then descending score and stable key within status. Reuse cursors only with the same query. Pages do not share a snapshot.
- **Future quarantine.** Reauthorize and re-read the exact test and scope immediately before action. Require current eligibility and a conditional operation tied to unchanged evidence, pending work and administrative state. Abort on change. A prior page, an `asOf` timestamp or a second read alone cannot prevent a concurrent write.

Contract references — `scoring/read.ts:7–71,90–104,170–214,243–303`, `scoring/context.ts:11–24`, [ADR-005 reading scores](../adr/005-scoring.md#reading-scores).

## HS-211 production prerequisites

**D · P1 · Suspended destructive operation after takeover. Production only.** See `scoring/activity.ts:108–137`, `db/storage.ts:64–79` and `scoring/recovery.ts:15–26`. I held a purge immediately before its first run deletion, after the ownership check. During the hold, the reader returned unavailable. I simulated lease expiry, completed a replacement purge, then ingested and scored four fresh runs. Releasing the old delete removed all four. The next checkpoint reported `OPERATION_LOST`, yet the surviving score still read current and eligible.

This requires a suspended destructive command, lease takeover and resumed ingestion. Ordinary dashboard reads and normal worker overlap cannot trigger that sequence. It is **strictly a deployment blocker**. Before deployment, fence the destructive writes themselves or ensure the superseded process cannot resume before reopening ingestion. Verify new evidence survives takeover. A checkpoint before a group of deletes cannot provide that guarantee.

Also complete combined API and worker resource measurements, worker lifecycle and readiness checks, R10–R14, existing schema and index migration rehearsal, authorized dependency audit and the 14 live Redis tests on a dedicated trusted instance. Include actual ACLs, connection isolation, stalls, restart and queue loss. These items do not drive the HS-210 verdict.

## Verification record

**83 selected tests passed** on disposable standalone MongoDB 8.0.4 and the Redis protocol stand-in. The shared filter selected nine tests and excluded 29. Four API files contributed 74 passes. The additional probes above used temporary Node scripts and isolated fixtures. A and B controlled read timing, C used normal uploads and D simulated lease expiry.

```powershell
node node_modules/vitest/vitest.mjs run packages/shared/test/scoring/score.test.ts -t "partial workflow reruns"
node node_modules/vitest/vitest.mjs run apps/api/test/scoring-read.integration.test.ts apps/api/test/scoring-recovery.integration.test.ts apps/api/test/admin-scoring.integration.test.ts apps/api/test/redis.test.ts --testTimeout=30000 --maxWorkers=2
```

Set `MONGODB_TEST_URI` to a disposable loopback instance for the API tests. No trusted Redis installation or Docker runtime was available. I did not run live Redis, repeat the full suite or election tests, perform a database migration, access hosted or held-out data, or run the online audit. The disposable server and data were removed.

**Recheck for GO.** Run A–C through the real read service after correction. Assert that no affected response grants unsupported eligibility, including totals and filtered pages. Repeat the focused regressions above. No hosted verification is required for this decision.
