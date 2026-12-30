> Provenance: HS-208-R2 was delivered in a review session on 24 Dec 2026 and not saved to the repository at the time. HS-209 recovered the final report from that session's record and saved it here. The wording is unchanged. Only link targets were adjusted to work from this folder.

# HS-208-R2 verification: GO for HS-209

All five P1 findings are fixed. I found four new P2 defects, none of which blocks starting the queue work. N1 must be fixed before the dashboard or quarantine uses the roll-up, and N2 before large test suites are supported.

I re-ran the suite against an isolated MongoDB 8.0.4: 452 tests pass (224 shared, 130 API, 14 web, 84 upload). Lint, type check and `git diff --check` are clean. A fresh Action build is byte-identical to the committed bundle.

## Original findings

| Finding | Status | Evidence |
|---|---|---|
| F1: history truncation | Verified fixed | Full-history, numeric-tie, older-conflict, truncation and sparse-overflow tests pass. At the default quota, 10,000 histories loaded complete with 101 MiB peak heap. |
| F2: lost updates | Verified fixed | A newer worker plus a new upload just before acknowledgement, and ownership loss between bulk batches, both stayed consistent. Two randomized runs with 3 workers and injected write faults showed 0 violations in 3,680 checks. |
| F4: stale labels | Verified fixed (see N1) | The environment-change and 14-day tests pass. Freshness is applied at read time, without a scheduler. |
| F5: sensitivity bounds | Verified fixed | Exact-fraction arithmetic reproduces all five counterexamples and matches all 176,851 cases (maximum error 1.05×10⁻¹⁴). The central score is always inside the bounds, and model parameters are unchanged. |
| F6: workflow collisions | Verified fixed | Path, call-ID, branch and legacy isolation tests pass. Reusable workflows still need `workflow-call-id`, as documented. |

## New defects (all P2, all reproduced except where marked)

**N1: "Re-run failed jobs" can turn a flaky test into "stable"** ([score.ts:157](../../packages/shared/src/scoring/score.ts#L157))
- **Cause:** current results must share the newest run *attempt*, but GitHub re-runs only the failed jobs.
- **Reproduced:** Linux is flaky and passed in attempt 1; only Windows ran in attempt 2. The label changes from `flaky` to `stable`, with `historicalFlaky: true`.
- **Fix:** never return `stable` while a fresh series from an earlier attempt of the same run is flaky or broken.

**N2: scoring large suites is very slow** ([load.ts:60](../../apps/api/src/scoring/load.ts#L60))
- **Cause:** above 2,000 tests, each chunk rescans the whole history, and the server-side `$in` filter is slow.
- **Measured:** one upload of 10,000 tests against 103 retained runs (49.6 MiB) took 115 s to load and 1 s to store. It did complete.
- **Risk:** from a smaller run, I estimate one database batch takes about 7 s of the server's 10 s socket timeout. A slower Atlas tier could time out on every attempt. Atlas is untested.
- **Fix:** for large key sets, drop the server-side filter and skip unwanted keys in `append`. Unfiltered scans were about 10 times faster; the change itself is untested.

**N3: one bad clock reading permanently breaks a series** ([context.ts:62](../../apps/api/src/scoring/context.ts#L62))
- **Cause:** the scoring time is stored with `$max`, so it can never move back.
- **Reproduced:** one call dated 200 days ahead, then correct calls. Pending markers were cleared, 0 executions counted, label `unknown`.
- **Fix:** reject a scoring time that differs from MongoDB server time by more than 10 minutes.

**N4: a purge that overlaps scoring can block a series** ([store.ts:40](../../apps/api/src/scoring/store.ts#L40))
- **Cause:** a worker that dies or fails mid-write can leave a score from before the purge.
- **Reproduced:** every later attempt fails with a duplicate-key error (E11000), markers stay pending, and the deleted data's `flaky` score is still stored.
- **Limit:** this needs scoring to run during a purge, which the docs forbid. It leaves part of the original F9 open.

## Corrections to the HS-209 contract

1. **Graceful shutdown (missing):** stop sweep timers, close the worker, then close MongoDB, with a bounded wait. Forced exit keeps the markers. The current 10 s server deadline is shorter than a large job.
2. **One job per series at a time:** upload scoring and stale refresh share concurrency 1 or a per-series lock. A "superseded" or claim-conflict error must not count toward dead-letter. With 3 competing workers, most attempts failed.
3. **Error types:** errors are currently plain messages.

   | Error | Handling |
   |---|---|
   | Superseded, duplicate key, incomplete acknowledgement | Retry with a new claim |
   | Pending run beyond the scoring horizon | Retry later |
   | Validator rejection (code 121) | Dead-letter |

4. **Orphaned scores (N4):** pausing for a purge must also drain active jobs. On a repeated duplicate key, delete the conflicting score only if its epoch differs from the current one in `series_state`.
5. **Dead-letter state:** key it by series. Remove failed BullMQ jobs or use new job IDs, because a retained failed job blocks re-adding the same ID. The sweep must page past backed-off series so they don't starve newer ones.
6. **Worker database client:** give it its own socket timeout, well above 10 s.

## Remaining limitations (non-blocking)

- **Replica sets:** ordering and recovery are verified on standalone MongoDB only. Atlas is a replica set, and the final ownership check is a read ([store.ts:52](../../apps/api/src/scoring/store.ts#L52)). By analysis, a stale read after failover could pass it; making that check a majority write would close the gap.
- **Repeated scans:** custom quotas above 50 MiB can trigger many rescans when splitting groups. A stale refresh of 10,000 tests needs 79 full-history scans.
- **Incomplete history:** one truncated series, even from an old environment, keeps that test `unknown` until it is recomputed or expires.
- **Not run:** real queue, hosted runners, failover, Atlas, held-out evaluation and the online `npm audit`.

## Verdict

**GO: proceed to HS-209**, including the six contract corrections. Do N2 early in that work, because it decides whether large jobs can finish.

I changed no repository code and made no commits. My reproduction scripts are temporary, in the session's scratch directory (local path removed before commit). I can save this report as `docs/reviews/hs-208-r2-verification.md` so Codex can read it.
