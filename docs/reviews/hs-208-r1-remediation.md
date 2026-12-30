# HS-208-R1 implementation report

24 December 2026 · [Independent findings](hs-208-scoring-review.md) · [Scoring model](../adr/005-scoring.md)

**Recommendation — proceed with HS-209 integration.** The five P1 regressions pass on isolated standalone MongoDB. The worker, scheduler, deployment and quarantine features remain outside this change.

## Resolution and acceptance criteria

The database regressions below run in [scoring.integration.test.ts](../../apps/api/test/scoring.integration.test.ts). The table gives the test names or search terms.

| Finding and root cause | Decision | Acceptance evidence |
|---|---|---|
| F5 · The all-unresolved endpoint could fall below the central score or miss an interior peak | Enumerate every unresolved count. Persist and validate both bounds. Keep model v1 | Five review examples in [score.test.ts](../../packages/shared/test/scoring/score.test.ts) and the [exhaustive grid](../../packages/shared/test/scoring/sensitivity.test.ts). MongoDB rejects inverted envelopes |
| F2 · Clocks ordered writes and rejected writes acknowledged unseen evidence | Use a durable generation per context, guarded replacements and a final ownership and coverage check | Concurrent claims, reversed writes, tied clocks, rollback, late reads, ownership loss, late uploads, failed writes, 501-key partial failure, lost responses and redelivery all pass |
| F1 · The newest 400 reports could evict the target before eligibility filtering | Read indexed test keys over the full time horizon and expose per-test completeness | Five “matches full history” cases agree with the pure scorer. Numeric ties, older conflicts, truncation and sparse overflow isolation pass |
| F4 · Environment summaries stayed authoritative until a scoring-time TTL | Separate branch and workflow scopes, select current workflow attempts, gate on age and refresh stale windows | “supersedes the old environment”, “historical flakiness” and “refreshes an aged window” pass |
| F6 · Display names collided across workflow files | Use repository-relative path and reusable call ID with a separate legacy namespace | Same-named files, legacy backfill, renamed display, call sites and branches remain distinct where required. [Contract](../../packages/shared/test/ingest/contract.test.ts), [Action](../../actions/upload/test/action.test.ts) and [copied bundle](../../apps/api/test/upload-action.integration.test.ts) regressions pass |

## Numerical verification

F and S count failures and passes on passable commits. For U unresolved failures choose k intermittent and U−k due to commit breakage, for every integer 0 ≤ k ≤ U. Evaluate v1 at (F+k,S) with fixed priors, likelihoods and reproduced-failure treatment. The central estimate uses k=0. The minimum and maximum are scenario bounds without calibrated coverage. They are separate from the conditional Beta failure-rate band.

| F, S, U | Central | All U | Minimum | Maximum | k at maximum |
|---|---:|---:|---:|---:|---:|
| 5, 1, 1 | 0.959886 | 0.947270 | 0.947270 | 0.959886 | 0 |
| 2, 1, 10 | 0.987955 | 0.847581 | 0.847581 | 0.987955 | 0 |
| 0, 1, 50 | 0.027052 | 0.283881 | 0.027052 | 0.987955 | 2 |
| 0, 1, 99 | 0.027052 | 0.098546 | 0.027052 | 0.987955 | 2 |
| 0, 2, 98 | 0.018218 | 0.688110 | 0.018218 | 0.999939 | 3 |

The helper rejects invalid counts and totals above 100. It requires O(U+1) time and O(1) extra space. All 176,851 triples including U=0 matched the full scenario range. The stable gate now uses the maximum with the existing rate limit. Zero gate changes occurred. Higher-priority decisions, including the flaky threshold on the central score, are unchanged.

Independent integer odds for 5,151 (F,S) pairs gave maximum absolute error 1.06×10⁻¹⁴. A separate compiled-library check using the exact predictive product for 176,851 (F,S,m) combinations found maximum breakage probability error 3.75×10⁻¹⁴. Direct binomial CDF inversion of both Beta endpoints across the grid gave maximum residual 5.11×10⁻¹⁵.

## HS-209 integration contract

> HS-209 implemented this contract with the corrections from [HS-208-R2](hs-208-r2-verification.md). Where they differ, [ADR-003](../adr/003-queue-and-worker.md) and [ADR-005](../adr/005-scoring.md) are current.

1. **Upgrade and recover.** Initialize validators and indexes, upgrade the API before the Action, and retire old writers. Run `backfillLegacyRuns(db, repoId)` for each repository at startup, including those without pending markers. Restartable pages of 250 atomically add a series ID and restore a marker per missing-key run. Legacy claims also run this repair. Ignore pre-R1 score documents without generation until TTL removes them. Rebuild from retained runs only.
2. **Dispatch.** Enqueue the upload ObjectId only. Resolve it through `contextOfRun` and complete vanished uploads. Call `scorePendingSeries` until it returns zero runs. Resolve only routing metadata before claiming. Never pass loaded evidence or generations between attempts. Start at concurrency one for memory. Correctness tolerates overlapping deliveries.
3. **Claim before selection.** Each claim majority-increments the same non-expiring `series_state` row for repository, branch, workflow identity, job and variant. Its epoch distinguishes purge and recreation. The monotone maximum scoring time defines the horizon. Only the generation orders replacements. A first-claim insertion conflict retries the atomic increment. Use primary majority reads and majority writes throughout.
4. **Load and recompute.** Capture up to 50 oldest pending IDs and the union of their test keys. A pending execution beyond the future allowance fails the attempt and stays pending. Recompute from the full bounded time window, including already processed runs. Roles of new arrivals are explicit. A concurrent insert may be observed by some reads, but its ID remains pending unless captured before history selection. No transaction or point-in-time cross-document snapshot is assumed.
5. **Persist and acknowledge.** Check ownership, replace each summary only in the same epoch with a strictly greater generation, in unordered batches of 500. Any rejected write, including duplicate key, aborts acknowledgement. Re-read state after the last successful write. A lower generation that read later cannot acknowledge a run missing from a higher generation. A claim starting after the final check reads evidence that was already durable at that check. Clear only captured IDs in the same context whose full results-key set is covered by persisted summaries. Check matched count. Ack is per run. There is no all-runs atomic commit.
6. **Retry.** On failure start again with a fresh claim. A partial bulk leaves markers. Lost acknowledgement responses can leave some or all IDs already cleared, each with durable coverage. Recompute the remainder. Completed redelivery writes no scores. Keep authoritative markers until covered, including during backoff or dead-letter handling. A completed explicit truncation is a successful unknown snapshot and can be acknowledged.
7. **Sweep.** Recover failed enqueue and active-job coalescing via the partial `scoring_pending` index on startup, after ingestion and with periodic bounded retries while work remains. Avoid permanent completed job IDs that suppress re-enqueue. Back off failing contexts independently and surface repeatedly failing contexts for repair. Log counts and IDs only. Sweep `stale_scores` for due, unexpired contexts and call `refreshStaleSeries` until zero (128 keys per call). This path uses the same fences and clears no upload markers. Apply read-time freshness even if the worker sleeps.

## History and current classification

The multikey `test_history` index targets repository, series, test and execution range. One cursor per chunk of up to 2,000 identities fetches batches of 32. A single-key query streams newest first. Multi-key reads avoid a blocking server sort. The shared selector orders each test by execution time, numeric run ID, attempt and upload key. Eligibility and source conflict detection cover the full inclusive 90 days through the ten-minute future allowance. Keeping older hash witnesses and exclusion counts requires reading beyond the 100th eligible result. Only the latest 100 consistent eligible observations enter the model. No failure text enters scoring.

The work limit is 50 MiB of source BSON per scan, plus the crossing report and cursor buffering. This covers the default repository quota. For larger quotas, split oversized groups, retry smaller subsets and isolate individual overflows. An incomplete test stores `history.complete=false`, a scanned-report count, unknown and `HISTORY_TRUNCATED`. Discard its partial evidence. The roll-up cannot rank an incomplete scope. Increasing capacity or waiting for retention to shrink history requires recomputation to restore completeness.

| Review case | Former label | Complete result |
|---|---|---|
| Three failures among 20, then 40 passes | stable | flaky, F=3 S=57 |
| 60 passes, then three failures among 40 | flaky | unknown, F=3 S=97 |
| Known flake, then two failures on new code | broken | flaky, F=3 S=47 m=2 |
| 400 cancellations after three failures among ten | unknown | flaky, F=3 S=7 |
| One pending result behind 400 unrelated reports | zero eligible | one eligible |

Use `rollUpStored(rows, now)` with one repository, identity, branch, workflow and job. The most recent eligible execution by time, numeric run ID and attempt establishes the active cohort. Matrix legs of that same run and attempt remain peers. A delayed older upload cannot displace it. A new environment with just one pass remains unknown. Forty clean passes in the new environment establish stability there, without proving a historical defect fixed. Retained historical flakiness is separately visible. A cancelled rerun cannot revive a prior label.

The 14-day maximum age for a current label is an implementation choice based on the review. A stale window fails closed even before the sweep. Refresh after the oldest selected observation reaches 90 days, sooner if an older conflicting hash may age out. TTL follows the newest eligible observation plus 90 days, with latest observed time or scoring horizon as fallbacks for empty evidence. Historical summaries are bounded by TTL.

## Workflow upgrade

The Action checks the repository prefix and ref format in `GITHUB_WORKFLOW_REF`. It sends the canonical, case-sensitive path under `.github/workflows/` and the caller-supplied `workflowCallId` when present. The strict API accepts legacy omissions. Legacy normalized names cannot join path-qualified histories. A file rename resets history. Display name changes alone preserve it. The original upload key and env-v1 fingerprints are unchanged. Reusable calls that might collide must supply distinct stable call IDs. The authenticated client asserts provenance, with no remote GitHub lookup.

## Local verification

Windows, Node 24.12.0, npm 11.6.2 and MongoDB 8.0.4 standalone on loopback. The following are single-run observations during the final suite. Data generation and explain calls are excluded. Load and score includes pending selection, evidence processing and the baseline. Store includes ownership checks and acknowledgement.

| History | Reports examined / present | Index keys examined | Query ms | Load and score ms | Store ms |
|---|---:|---:|---:|---:|---:|
| One test in every report | 150 / 150 | 150 | 14.0 | 17.4 | 7.5 |
| One test per 20 reports | 150 / 3,000 | 150 | 11.9 | 18.8 | 7.2 |
| 500 tests in every report, 75,000 outcomes | 150 / 150 | 75,000 | 43.9 first page | 592.3 | 220.5 |

The first two query measurements read all matching reports. The wide query measures time to the first buffered batch and cursor close. The load column covers the entire history in all three cases. An initial 128-key version took 1,740 ms to load and score the wide case. The revised projection avoids repeated scans and filtering when every result belongs to the target set. These timings do not establish Atlas capacity or latency percentiles.

| Suite | HS-208 | HS-208-R1 |
|---|---:|---:|
| Shared | 210 | 224 |
| API | 101 | 130 |
| Web | 14 | 14 |
| Upload | 79 | 84 |
| **Total** | **404** | **452** |

- Passed lint, workspace type checking, full suite, production build and `git diff --check`. All 48 database scoring tests ran, alongside ingestion and copied-Action integration tests.
- [Label-blind replay](../../apps/api/test/ingest.integration.test.ts) preserved 50 reports, 40 identities, 2,000 outcomes, 1,570 passes and 430 failures. All retries were duplicates with identical totals. No held-out executions, labels or tuning were used.
- Two builds of [the Action runtime](../../actions/upload/dist/index.js) produced SHA-256 `1dc1f801c2444675aa4414e144369d3ceef4242ca6cdff40e44798d47827951c`.
- Offline `npm ls --all` and isolated `npm ci --offline --ignore-scripts --no-audit --dry-run` succeeded with unchanged lockfile SHA-256 `bc2c42385d0352bc8b153639d6e4d3674ec4c905a2b3cd6d3206f3540ecf2274`. No dependencies were added in R1. The online vulnerability audit remains blocked and was not attempted.
- Updated [ADR-002](../adr/002-ingestion-and-data-model.md), [ADR-004](../adr/004-github-actions-upload.md), [ADR-005](../adr/005-scoring.md), [spec](../spec.md) and the [GitHub Actions guide](../integrations/github-actions.md). Marked the [HS-207 plan](../plans/hs-207-scoring.md) as historical. The independent review remains unchanged.
- Working tree at verification was `main` at `382900f`, five commits ahead of origin/main. The 16 modified tracked files and 41 untracked files include existing HS-205 through HS-207 work. Nothing staged, committed, pushed or deployed.

## Remaining risks

- Standalone tests cover ordering and recovery. Replica failover, hosted GitHub runners, Atlas and real queue scheduling remain untested. Keep ingestion and workers paused during administrative purge. Epoch checks reject pre-purge work, but purge spans collections.
- Index space grows with outcomes. Generation state persists until purge. Scores and indexes remain outside the repository upload quota. Monitor global storage, heap and event-loop latency before increasing concurrency or enabling large custom quotas. Oversized histories can require repeated scans.
- Legacy display-name collisions cannot be reconstructed. Separate legacy series should be treated as lower-provenance evidence. Caller-supplied timestamps, reruns, missing matrix legs and changing runner images limit what the latest observed attempt can say about current behavior.
- The 14-day policy and active matrix cohort are operational choices. Model v1 still assumes independent distinct uploads, including several in one workflow attempt. Conditional rate with basis `none` is a prior. Detection accuracy and calibration have not been measured.
