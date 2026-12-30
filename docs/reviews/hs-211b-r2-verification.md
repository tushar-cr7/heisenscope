# HS-211B-R2 · Release checkpoint

28 December 2026 · `hs-210-dashboard` · Parent `9917c3a3d9e6bb590ef003c5bbc20d9c626d7760`

**GO for isolated release-candidate CI. All nine local verification requirements passed.** This decision accepts [R1](hs-211b-r1-remediation.md) under the [maintenance-only design](../adr/003-queue-and-worker.md#purge-and-reset) and supersedes the [original rejection](hs-211b-verification.md) for this checkpoint. The commit containing this review is the candidate. Use its full SHA for any later run.

**Authority stops at the local commit.** Publishing the history and performing the online audit each require separate owner approval. Dispatch includes the audit. Production deployment, merging and remote destructive administration remain blocked. Keep `DESTRUCTIVE_OPERATIONS_APPROVED = false` for v1.0.

## Independent results

| Check | Result and reproduction |
|---|---|
| 1 · Recreated identities | **Pass.** I held the actual registry delete after it captured two rows, recreated both through an identical retry of the same retained run, then released the delete. Both new stamps differed from the old ones. One run and both names survived. This isolated filter check deliberately bypassed normal scheduling in a disposable database. |
| 2 · Admission and maintenance | **Pass.** I paused before `runs.insertOne` and again after insertion before confirmation. At both points two purges and a reset timed out with `UPLOADS_ACTIVE`. Each upload finished with one run and one name. Aging a live admission to the epoch did not permit either command. While a destructive write was held, new uploads were refused. Other repositories remained usable. |
| 3 · Registry failure and retry | **Pass.** With an admitted upload held before the insert, purge was refused. I removed the two disposable names and injected a network failure into registry repair. The HTTP response was 503 `UNAVAILABLE` with `Retry-After: 5`. The identical request returned 200 `duplicate` with the same upload ID, both names restored and the entire retained run, including its pending marker and revision, unchanged. |
| 4 · Interrupted maintenance | **Pass.** I held purge at the run and name deletes and reset at the score delete. Setting the former lease deadline to the epoch enabled neither takeover nor named recovery. Both returned `OPERATION_IN_PROGRESS`. After the owner completed, two failures and two passes on one commit left four runs after purge or five after reset, one name and no pending work after scoring. Child-process regressions checked suspension, death, explicit recovery by ID and competing recoveries. |
| 5 · Unverifiable owners | **Pass.** Missing machine, missing PID, neither field, and a foreign machine all blocked recovery and preserved the hold and evidence. Simulated `EPERM`, `EACCES`, `EINVAL` and unknown PID-probe errors all returned “may resume”. Silence alone does not release the hold. |
| 6 · Migration | **Pass.** On the restored `382900f` layout I added hidden legacy `runs.series_recent` and `scores.my_custom_index` on the retired key. Plan returned `UNKNOWN_INDEX`, apply refused and both survived. Removing the hidden option allowed retirement of the exact legacy definition. The custom definition remained identical and a second apply had no steps. Regressions also exercised changed options, rechecks before dropping and interruption recovery. |
| 7 · Exact-page stalls | **Pass.** With 100 real series keys, no consumer and 14 passes at simulated 30-second intervals, offers alternated 100 and 0 seven times. At 390 seconds all 100 remained pending and readiness returned false with `STALLED`. Tests also covered multiple pages, refresh demand and recovery. |
| 8 · Occupied health port | **Pass.** With the loopback port already bound, the worker exited 1 in 1.67 s on standalone and 1.69 s on the replica set. It identified the health port, never reported startup and left no heartbeat. The regression also sampled heartbeats during startup and checked pending work. |
| 9 · Mandatory Redis execution | **Pass for gate enforcement.** Both workflow files parsed locally. I exercised the [release job's actual gate arguments](../../.github/workflows/release-candidate.yml) against six real Vitest JSON reports with Redis deliberately unavailable. Vitest exited 0 each time with 14 skips in each queue run and two restart skips. The [gate](../../.github/scripts/require-tests.mjs) exited 1. Ordinary CI rejected the skipped queue as well. |

For the positive gate control I used synthetic passing statuses with the real test names. Five reports of 14 passes plus two restart passes opened the gate with 16 distinct identities. Changing one result to skipped in **each of six separate trials** closed it every time. A duplicate replacing a restart, a missing restart and a missing report also failed. Ordinary CI permits exactly the two restart skips. The dedicated release job permits none. **No live Redis success is claimed.**

## Execution record

Windows, Node 24.12.0, Vitest 4.1.12, MongoDB 8.0.4. All databases were new, disposable and loopback-only. No existing database or local credential file was used.

| Topology | Outcome |
|---|---|
| Standalone | 227 passed, 0 failed, 0 skipped in 12 files, 77.86 s |
| One-member replica set | Same 227 passed, 0 failed, 0 skipped, 94.52 s |
| Three-member replica set | Independent overlap, retry, ownership and suspension probes passed. I verified two real primary changes, one during admission before run insertion and another during the suspended registry delete. |

The two suite runs repeat the same tests. To repeat the selection from `apps/api` with the shared package built, set `MONGODB_TEST_URI` to a fresh disposable loopback server and run

```powershell
node ../../node_modules/vitest/vitest.mjs run --maxWorkers=2 `
  test/maintenance.integration.test.ts test/destructive-fencing.integration.test.ts `
  test/destructive-guard.test.ts test/migrate.integration.test.ts `
  test/progress.integration.test.ts test/process.integration.test.ts `
  test/scoring-recovery.integration.test.ts test/ingest.integration.test.ts `
  test/admin-scoring.integration.test.ts test/worker-runtime.integration.test.ts `
  test/health.test.ts test/release-gate.test.ts
```

## File and history review

I reviewed the 43 modified and 39 new implementation, fixture and documentation files before adding this report. The local scan covered the candidate tree, all 318 prior reachable blobs and messages and identity metadata for all 18 prior commits. This includes the 11 commits beyond the locally cached `origin/main`, since a new isolated repository would receive the full ancestry.

- I found no live credential, private test evidence, held-out dataset or temporary output intended for inclusion. Matches included redaction examples, placeholder configuration, synthetic repository token hashes and public service URLs. I checked the schema fixtures, sanitized reference fixture provenance and 11 historical demo images. Local environment files, logs, probe files and generated reports are excluded. The Atlas credential file relies on a local Git exclusion.
- **Privacy decision remains with the owner.** Fourteen prior commits, including ten of the eleven beyond cached `origin/main`, contain a personal email in author and committer metadata. History also contains names, time-zone offsets, co-author trailers and public account references. The configured local identity also uses the personal address. Publishing even to a private repository transfers this metadata. No history was rewritten.

## Remaining boundaries

Use the [isolated CI procedure](../operations/release-candidate.md) only after both approvals. Require a run at the exact candidate SHA, all 16 live cases and repeats, Linux process checks, full verification and approved audit results. No hosted run, online audit or deployment was performed.

The exclusion tests cover the supported single API process and local purge/reset commands. Stop all writers before maintenance, including older releases. Migration is offline and relies on that operator confirmation. Its live-upload check counts only recent admissions, and index revalidation cannot exclude concurrent administrative DDL. Keep writers and other schema administrators stopped throughout. Same-machine recovery, authenticated server write inspection and Linux behavior remain limits on broader use.
