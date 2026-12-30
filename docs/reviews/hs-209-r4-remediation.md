# HS-209-R4 remediation report

26 December 2026 · Uncommitted working tree on `382900f` · [Verification being answered](hs-209-r3-verification.md) · [ADR-003](../adr/003-queue-and-worker.md) (still Proposed) · [ADR-005](../adr/005-scoring.md) · [HS-211 checklist](../operations/production-checklist.md)

**Findings A, B and C are fixed. HS-210 can start against `readTestScores`.** Finding D is not fixed and still blocks deployment. This is the implementer's own verification; nobody independent has reviewed these changes.

## 1. Findings

Paths are relative to `apps/api/src/`.

| Finding | Cause | Correction |
|---|---|---|
| **A** · A series first scored during a read escaped validation | The two revision sets were compared for removals and for changes to series already read, not for additions | A series that appeared or vanished marks the whole repository and the read is repeated (`scoring/read.ts:157`) |
| **B** · An expired representative hid other waiting uploads | Reports were grouped in one query and their scope looked up in a second | One aggregation returns counts together with repository, branch and scope (`scoring/read.ts:112`). There is no second lookup |
| **C** · The 100-execution cap restored a retired variant | The newest workflow run was taken from the capped selection | It is taken from all eligible, conflict-resolved observations before the cap (`packages/shared/src/scoring/evidence.ts:179`). The statistics still use the last 100 |
| **D** · A suspended destructive command after takeover | – | Deferred. See [section 6](#6-finding-d-still-blocks-deployment) |

The model, its parameters and partial re-run behaviour are unchanged. No dependency, index or schema changed.

Two related corrections came out of this work:

- **Snapshot age (follows from C).** The observation that names the newest run can now be older than the window. A snapshot goes stale when that observation passes 90 days (`scoring/store.ts:19`).
- **Legacy reports (same query as B).** The search for reports without a series ran alongside the pending query, so one upgraded between the two was missed by both. It now runs first.

## 2. Counterexamples before and after

The review's probe scripts were not kept, so I rebuilt them from its written steps and ran one script against the old and new source. The old source reproduced the review's numbers. "Eligible" and "flaky" are the report's `quarantineEligible` and `classifications.flaky`.

**A · a new Windows variant is scored during the read**

| Read | Waiting | Answer before | Eligible, flaky before | Answer after | Eligible, flaky after |
|---|---:|---|---|---|---|
| Before scoring | 1 | pending / unknown | 0, 0 | pending / unknown | 0, 0 |
| Interleaved | 0 | **current / flaky** | **1, 1** | current / unknown | 0, 0 |
| Repeated | 0 | current / unknown | 0, 0 | current / unknown | 0, 0 |

List and detail queries gave these rows. The `{ classification: "flaky", limit: 1 }` query returned A in the interleaved read before, and an empty page in all three reads after.

**B · the oldest waiting report expires during the read**

| Read | Waiting, answer before | Eligible before | Waiting, answer after | Eligible after |
|---|---|---:|---|---:|
| First | 2, pending / unknown | 0 | 2, pending / unknown | 0 |
| Interleaved (1 marker left in MongoDB) | **0, current / flaky** | **1** | 2, pending / unknown | 0 |
| Next | 1, pending / unknown | 0 | 1, pending / unknown | 0 |

The interleaved answer after the fix reports 2 because it counted both reports before one expired. The flaky-only page was nonempty before and empty after.

**C · later passes from run 100 in the replacement variant**

| Later passes | Stored newest run before | Answer before | Stored newest run after | Answer after |
|---:|---:|---|---:|---|
| 99 | 102 | stable, ineligible | 102 | stable, ineligible |
| 100 | 100 | **flaky, eligible** (Linux run 101) | 102 | stable, ineligible |
| 101 | 100 | **flaky, eligible** (Linux run 101) | 102 | stable, ineligible |

Distinct upload keys and distinct attempt numbers gave the same results.

## 3. Read-consistency guarantees

For one `readTestScores` call:

1. Series revisions are read before and after, for the whole repository, and compared in both directions.
2. A changed series that was read marks its scope. A series that appeared or vanished marks everything.
3. Any mark discards the attempt before totals, filters, ranking or paging. There are at most four attempts. What still changes is reported `pending`: unknown, no score, not eligible.
4. A waiting report and its scope are read together. Its expiry cannot hide another waiting report.
5. The newest workflow run of a scored series does not depend on the statistical window. A truncated history yields no run and no authority.

Limits:

- **Unrelated new series cost a retry.** A new series anywhere in the repository repeats the read, because its branch is not known from its revision. If two reads in a row see one, the whole answer is `pending` for that call. This can happen while a repository is onboarded or a runner image update starts many new series.
- **Created and removed within one read** is invisible to two snapshots. It takes a purge or reset finishing inside the read, and both are disabled in production.
- **An answer holds for its `asOf`.** Read again immediately before acting. Pages are still not a shared snapshot.
- **The pending query now fetches waiting reports** instead of reading the index alone. Median of five reads on local MongoDB with a warm cache:

  | Waiting reports × results | Data | Before | After |
  |---|---:|---:|---:|
  | 100 × 500 | 2 MiB | 18 ms | 13 ms |
  | 2,000 × 500 | 46 MiB | 19 ms | 21 ms |
  | 20,000 × 5 | 9 MiB | 71 ms | 131 ms |

- **Development databases:** scores written before this change keep their old newest run until the series is next scored or refreshed. Nothing is deployed, so no production data is affected.

## 4. Regression tests

In [scoring-read.integration.test.ts](../../apps/api/test/scoring-read.integration.test.ts):

| Block | Line | Covers |
|---|---:|---|
| A series scored for the first time during the read | 253 | List, detail, flaky-only, pages with totals, repeated additions (fails closed), an addition on another branch |
| Waiting reports that expire during the read | 319 | List, detail, flaky-only, scope by workflow file, call site and job, a legacy report upgraded mid-read |
| The statistical window and the workflow cohort | 389 | 99, 100 and 101 later executions, snapshot age, an empty window, truncated history |

[evidence.test.ts](../../packages/shared/test/scoring/evidence.test.ts) lines 103 and 116 cover the newest run beyond the window, and that no excluded, conflicting or out-of-horizon execution can name it.

Thirteen of the new integration tests and both new shared tests were run against the old code and failed there. The other new tests are guards that the old code also passed or that cover new behaviour. I then broke six guards one at a time (addition check, branch filter, call-site grouping, cohort source, snapshot age, empty window); a test failed for each.

## 5. Checks

| Check | Result |
|---|---|
| Automated tests | **635 passed, 0 failed, 14 skipped** (live Redis). Shared 235, API 302, web 14, Action 84 |
| Lint, type check, `git diff --check` | Pass |
| Production build | Pass, with `VITE_API_URL=https://api.example.invalid` as in CI |
| Action bundle | Unchanged, `1dc1f801…7951c` |
| Reference dataset | Test fixtures identical to the commit |
| MongoDB | 8.0.4 standalone on loopback, one database per test. The official Windows archive matched MongoDB's published SHA-256; the binary itself carries no signature |
| **Live Redis** | **Not run.** No trusted Redis on this machine, and no unsigned Redis was used |

Held-out evaluation was not run and no hosted service was used.

On Windows, start vitest from a path with an uppercase drive letter (`C:\…`). From `c:\…` the suites load no tests and report `Cannot read properties of undefined (reading 'config')`.

## 6. Finding D still blocks deployment

**Confirmed P1, not fixed.** A purge or reset that is suspended and replaced can still send a delete, removing evidence while its scores keep reading as current and eligible.

- `purge-storage` and `reset-series` must not be run against production until the fix is verified. The code has no switch that enforces this; it is an operating rule.
- Recorded in the new [HS-211 production checklist](../operations/production-checklist.md), the [runbook](../operations/scoring-worker.md#pause-and-purge) and [ADR-003](../adr/003-queue-and-worker.md#purge-and-reset), whose earlier wording understated the effect.
- Until then a production repository cannot be purged on request. Runs still expire after 90 days.

## 7. Git status

Branch `main` at `382900f`. Nothing was committed, pushed or deployed. The files changed here are:

- `apps/api/src/scoring/`: `read.ts`, `load.ts`, `store.ts`
- `packages/shared/src/scoring/evidence.ts`
- `apps/api/test/scoring-read.integration.test.ts`, `packages/shared/test/scoring/evidence.test.ts`
- `docs/adr/003-queue-and-worker.md`, `docs/adr/005-scoring.md`, `docs/operations/scoring-worker.md`
- New: `docs/operations/production-checklist.md` and this report

All sit in paths that were already modified or untracked from HS-209, so `git status` shows the same entries as before.

## 8. HS-210 readiness

**GO.** Build lists, details, badges, counts and eligibility on [`readTestScores`](../../apps/api/src/scoring/read.ts), under the [R3 contract](hs-209-r3-verification.md#hs-210-read-service-contract). Its interface did not change. Show `pending` as an ordinary state, since it can appear for a single call during onboarding.

This does not clear deployment. That still needs finding D, the live Redis tests and the rest of the [checklist](../operations/production-checklist.md). ADR-003 stays Proposed until final technical approval.
