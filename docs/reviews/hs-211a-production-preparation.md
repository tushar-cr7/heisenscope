# HS-211A production preparation

27 December 2026 · Uncommitted working tree on `9917c3a`, branch `hs-210-dashboard` · [Checklist](../operations/production-checklist.md) · [Deployment guide](../operations/deployment.md)

**Finding D and R10–R14 are resolved locally and ready for independent verification (HS-211B). Production stays blocked.** Live Redis, the dependency audit and everything hosted are unverified. This is the implementer's own report.

| Open before deployment | Why |
|---|---|
| Independent review of finding D | Purge and reset stay disabled in code until then |
| Live Redis tests, 14 existing and 2 new | No trusted Redis was available. The two new ones have never run |
| Online dependency audit | Only allowed in an authorized environment |
| Network access to Atlas | The free durable option broadens access and the closed one costs money. Owner decision |
| Capacity on Railway and Atlas | Atlas Free throttles at 100 operations per second. Scoring needs about one per test |

## 1. Finding D: destructive operations

**Cause.** Each delete was preceded by an ownership check, but a process can be suspended between the two. Its filter then matched whatever existed when it woke up. The flaw was not limited to `runs`: every delete of the purge and reset had it, and so had the update that asks for scoring again.

**Fix.** The delete is now limited to documents that the command saw while it was the owner: read a page, prove ownership with a majority write, delete exactly those documents by `_id` and by a random value that a recreated document cannot have ([fence.ts](../../apps/api/src/db/fence.ts), [ADR-003](../adr/003-queue-and-worker.md#purge-and-reset)). There is no lock that never expires, so nothing new needs manual recovery.

| Requirement | Evidence |
|---|---|
| A late purge or reset cannot delete new evidence | The review's scenario, with each destructive write held in turn. On the old code 16 of 19 tests failed, and the purge removed all four new runs. Now all 19 pass, on a standalone server and on a replica set |
| A superseded command cannot change new scoring state | The same tests compare state, scores, failures and markers before and after the late write |
| Interrupted operations can be recovered | A second command takes over after the lease, or at once after a failure. Existing tests, unchanged in this respect |
| Uploads do not reopen while an old writer is dangerous | An old writer is no longer dangerous. In addition uploads are refused during a purge, also an interrupted one |
| Repository isolation | Every filter still names the repository. A second repository is checked in the tests |
| No silent loss | An upload that overlaps a purge is deleted whole or kept whole. The API checks its test names again after storing the run |

**Guard.** `purge-storage --execute`, `reset-series` and the rebuild of a migration refuse any database that is not on this computer, before connecting and again after asking the server for its own names. It is a constant in [destructive.ts](../../apps/api/src/db/destructive.ts), not a setting.

**Limits.** The guard protects the commands of this repository. Somebody with database credentials can still delete by hand.

## 2. R10–R14

| Item | Resolution | Evidence |
|---|---|---|
| **R10** Logs | Error names and codes come from fixed lists, identifiers must match their format, and the check sits in the log function itself. Unknown values become `UNRECOGNIZED_ERROR` or `INVALID` | [log.test.ts](../../apps/api/test/log.test.ts), 30 tests with secrets in names, codes, job IDs and nested fields |
| **R11** Failure listing | Pages of up to 200 with a continuation value, bound to the repository. **The output changed** from a list to `{ failures, truncated, next }` | 402 entries of one repository, each listed once, and none of the 30 that belong to another |
| **R12** Resources | Measured, see [section 4](#4-local-resource-measurements). Repeat with `npm run bench -w @heisenscope/api -- <scenario>` | Three rounds |
| **R13** Upgrades | `admin:migrate`, see [section 3](#3-schema-and-index-migration) | [migrate.integration.test.ts](../../apps/api/test/migrate.integration.test.ts), 30 tests |
| **R14** Readiness | Process, database, queue, initialization, last reconciliation, last score, oldest work, and retrying or dead series are reported separately. A live worker that achieves nothing for five minutes is `STALLED`. The API's `/ready` now also requires an initialized schema | [health.test.ts](../../apps/api/test/health.test.ts), 16 tests, and tests of the real worker with Redis down and with an index conflict |

The runbook explains [each field and reason](../operations/scoring-worker.md#check-its-health).

## 3. Schema and index migration

`plan` only reads. `apply` looks at the database, does what is missing and can be repeated after any interruption. It refuses to start if it finds something that it does not understand, and then changes nothing. It never drops a collection and never deletes an upload, repository or test name.

The old databases in the rehearsal were written by **the old code itself**, taken from git and run against a disposable server. They are kept as [fixtures](../../apps/api/test/fixtures/schema). The unreleased layout of HS-207 was never committed and had to be rebuilt from its documents.

| Rehearsal | Steps found | Result |
|---|---|---|
| Clean install | `schema` | Identical to what the services create themselves |
| `382900f`, before scoring | `schema`, `identities` | All 16 uploads kept, identified, then scored |
| `5198d15`, before HS-210 | `schema` | All rows kept. Dead and waiting series continue after `retry` |
| `9917c3a`, the last checkpoint | `schema` | Every row identical, including read tokens |
| Unreleased HS-207 layout | `retire-indexes`, `schema`, `revisions`, `rebuild` | All 18 uploads kept, scores computed again |
| The same, interrupted after each of the five steps | – | The second run completes it |

After every upgrade, collections, validators and indexes equal those of a clean install.

| R13 topic | Handling |
|---|---|
| Legacy `series_recent` | Dropped by its exact old definition, then created. Without the migration the services report `SCHEMA_CONFLICT` |
| Workflow identity | Computed from the stored fields. A path is never guessed from a display name |
| Existing scores, old failure keys | Rows of an older layout are deleted and computed again. Scoring is requested **before** the delete. Needs `--approve-rebuild` and is blocked outside a local database |
| Request revisions | Added where missing |
| Read tokens, branch index | New optional field and new indexes. No row changes |

**Production is probably a clean install.** `main` is at `06866bb`, which creates no collection. I did not look at the production database, so `plan` must confirm it.

**Permissions.** Changing a validator needs `dbAdmin`. Everything that the services do in normal operation, including restarts, worked with `readWrite` alone.

## 4. Local resource measurements

Windows 11 laptop with 12 logical processors, Node 24.12, one standalone MongoDB 8.0.4 on the same machine. Built code, API and worker as separate processes, each with a 256 MB heap limit. **These numbers do not show what Railway or Atlas can do.** Memory is the Windows working set. The queue was a stand-in, so **Redis and BullMQ traffic were not measured**.

Ranges cover three rounds. Percentiles come from the stated number of requests in each round.

**Memory and CPU**

| | Idle | Peak under load | CPU under load (1 = one core) |
|---|---:|---:|---:|
| API | 75–78 MB | **316 MB** | up to 1.26 |
| Worker | 71–72 MB | **290 MB** | up to 0.64 |
| Both in one process | 77–79 MB | Not measured | – |
| `npm run start` around the API, one run | +66 MB | – | – |

Peak heap was 156 MB in the API and 131 MB in the worker. Both processes idle at about 0.02 cores or less.

**Uploads over HTTP**

| Tests per report | Request | n | One at a time, p50 / p95 | Four at once, p50 / p95 |
|---:|---:|---:|---:|---:|
| 500 | 86 KB | 60 | 22–33 / 31–47 ms | 78–116 / 96–135 ms |
| 2,000 | 343 KB | 40 | 51–77 / 61–124 ms | 187–347 / 203–401 ms |
| 10,000 | 1.7 MB | 20 | 222–393 / 244–445 ms | 832–1,389 / 957–1,588 ms |

About 14 database operations per upload at any size.

**Scoring one new upload on top of a history**

| History | n | Time | Database operations |
|---|---:|---:|---:|
| 500 tests × 400 reports | 20 | p50 0.66–0.71 s, p95 0.76–0.84 s | 586 |
| 2,000 tests × 400 reports | 20 | p50 2.6 s, p95 2.7–2.9 s | about 2,090 |
| 10,000 tests × 100 reports | 6 | 5.3–6.1 s, too few for percentiles | 10,053 |
| 10,000 tests × 1,500 reports, each test in 1 of 50 | 6 | 3.0–3.4 s, too few for percentiles | about 10,230 |

**Dashboard reads**, 120 requests each

| Page | One at a time, p50 / p95 | Eight at once, p50 / p95 | Operations |
|---|---:|---:|---:|
| Branches | 16 / 32 ms | 156 / 173 ms | 2 |
| Test list, 2,000 tests × 300 reports | 44–46 / 65–79 ms | 340–412 / 545–606 ms | 13 |
| Test list, 10,000 tests × 900 sparse reports | 239–243 / 296–308 ms | **2.0 / 2.8–3.0 s** | 21 |
| One test (two rounds) | 18–21 / 33 ms | 157–159 / 173 ms | 10 |

In one round, 2 of 120 list requests at eight at once were refused with 503. That is the intended limit on waiting readers.

**Everything together** for 40 seconds: two repositories uploading 2,000 tests every 0.7 s, one uploading 10,000 every 4 s, four readers, and scoring. All 93–95 uploads and 301–304 reads succeeded. Upload p95 was 671–682 ms and read p95 310–332 ms. API and worker peaked at 281–287 MB and 275–284 MB. The longest scoring job took 26–27 s, inside the 45 s shutdown limit.

**Backlog** of 3,001 uploads in 151 series: drained in 20–21 s, at 144–151 uploads per second and 200 MB. With that backlog in place, `status` answered in 10–11 ms (p50).

**What follows from this**

- One 512 MB service holds the API or the worker, not both.
- MongoDB saw up to 24 connections, including those of the measurement. Atlas Free allows 500.
- **Atlas Free is likely the tightest limit.** At 100 operations per second, scoring a 2,000-test upload could take about 20 s and a 10,000-test upload about 100 s. This is arithmetic. How Atlas counts bulk writes is unknown.

## 5. Recommended hosting architecture

**Three Railway services: API, worker and Redis, one replica each.**

| | Separate services (recommended) | One service, one process | One service, two processes |
|---|---|---|---|
| Idle memory of API and worker | About 150 MB | About 78 MB | About 150 MB |
| Peak, against 512 MB per service | 316 and 290 MB, each fits | At risk: they share one heap | About 600 MB, does not fit |
| A crash in scoring | Uploads continue | Uploads stop | Depends on a supervisor that we would have to write |
| A long scoring job | API unaffected | Delays requests, by about 85 ms at p99 | API unaffected |
| Shutdown time | 10 s and 45 s, set separately | One for both | One for both |
| Supervision | Railway, per process | Railway | Own code |

- **Starts, signals, restarts.** `node` is the main process, so SIGTERM arrives. Railway restarts a failed process up to ten times. Draining is 15 s and 60 s.
- **Pending work** lives in MongoDB and survives any restart.
- **Cost** is tight against the $5 of monthly usage. Local idle memory would cost about $1.50 a month. Railway earlier showed 229–237 MB for the API alone, and at such sizes three services come close to $5 before CPU. Observe it before relying on it.
- **If it does not fit,** run the worker only for part of the day. Uploads wait safely.

This replaces the single service of ADR-001, which was planned before the worker existed.

## 6. Redis verification

| | Status |
|---|---|
| 14 live queue tests | **Pending.** Skipped locally. No Docker, WSL or trusted Redis was available, and unsigned builds were not used |
| Real server restart with loss of all jobs, repeated worker crashes under backlog | **Written, never executed** ([redis-restart.integration.test.ts](../../apps/api/test/redis-restart.integration.test.ts)) |
| Release-candidate workflow with the official `redis:8.2` | **Written, never run** ([release-candidate.yml](../../.github/workflows/release-candidate.yml)). No YAML tool was available to check its syntax |
| Worker without Redis, commands against a stand-in | Tested, as before |

| Ticket item | Covered by |
|---|---|
| Delivery, delayed retries, dead letters, graceful shutdown | The existing 14 |
| Connection isolation, scoped cleanup | The existing 14, with foreign keys and a foreign connection that must stay untouched |
| Stalled jobs | The existing 14 |
| Restart, state loss, backlog, repeated crashes | The two new tests |

## 7. Remaining hosted prerequisites

The [checklist](../operations/production-checklist.md#gates-before-the-first-deployment) is the list to work from. CI already ran lint, types, all tests with MongoDB and Redis, builds and the Action bundle check. The new schema upgrade tests and a digest of the 50 reference reports now run in it as well. The reference data is unchanged: 50 reports, 40 identities, 2,000 executions, 1,570 passed, 430 failed. The hosted check with the Flaky Zoo is [prepared](../integrations/github-actions.md#verify-the-action-on-github).

## 8. Environment variables

The table with every variable, its service and whether it is secret is in the [deployment guide](../operations/deployment.md#variables), with templates in [deploy/](../../deploy/README.md). In production both processes refuse to start without TLS and a login for MongoDB, a protected Redis, and HTTPS origins. **Check the present Railway values against these rules before the first deployment**, because a violation stops the API from starting.

## 9. Rollout

[Ten steps](../operations/deployment.md#rollout): gates, records, access, migration plan, migration, Redis with API, worker, dashboard, Action check, 24 hours of observation. Merging to `main` deploys automatically, so the first five come before the merge.

## 10. Rollback

[Table of cases](../operations/deployment.md#rollback). One finding matters most:

> **Once this release has stored an upload, no earlier release with uploads can replace it.** I ran the real code of `382900f`, `5198d15` and `9917c3a` against such a database. Each started normally and then refused the next upload with `DATABASE_ERROR`, because its validator rejects the new field on test names. The safe target is `06866bb`, which uses no collection, or a fix forward.

## 11. Operational restrictions

- Do not open the destructive guard before HS-211B has approved the fix.
- Do not use `/ready` as a health check on Railway. An outage of the database would use up the restarts and leave the service down.
- Do not run a second API replica. The storage quota is enforced inside one process.
- Do not widen the Atlas allowlist, buy static addresses or change a plan without the owner's decision.
- Do not use an unsigned Redis build, also not for tests.
- Run the live Redis tests only against a disposable server.

## Checks

| Check | Result |
|---|---|
| Tests on MongoDB 8.0.4 | **899 passed, 16 skipped, 0 failed**: shared 243, upload 84, web 75, API 497. Before: 761 and 14 |
| Fencing, recovery, migration and process tests on a replica set | 90 passed |
| Lint, type check, production build | Pass |
| Action bundle after a rebuild | Identical |
| Reference fixtures | Unchanged, digest `f29e3467…2f04` |
| Built API and worker with the recommended start commands | Start, answer `/health` and `/ready` |

**Existing tests that changed**

- A reset that is replaced during its last step now ends with `OPERATION_LOST` instead of reporting success.
- Tests that held `deleteOne` on `series_state` now hold `deleteMany`.
- `list-failed` tests expect the new output.

**For the reviewer.** The log tests (R10) and the readiness tests (R14) were written together with the code, so nobody saw them fail first. The finding D tests were run against the old code.
