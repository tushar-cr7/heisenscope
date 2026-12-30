# HS-211 production checklist

**Production is blocked.** Nothing here has been verified on a hosted deployment. Release preparation for v0.1.0. Record exact-SHA run results in the release report. A tick means that it was done and tested locally. It does not replace the independent review.

## Blocker: keep destructive operations disabled

`purge-storage --execute`, `reset-series` and the `rebuild` step of a migration **refuse to run against anything but a database on this computer**. The constant `DESTRUCTIVE_OPERATIONS_APPROVED` in [destructive.ts](../../apps/api/src/db/destructive.ts) decides this. There is no setting or option that overrides it.

The defect was a confirmed P1 ([HS-209-R3, finding D](../reviews/hs-209-r3-verification.md#hs-211-production-prerequisites)): a command that was suspended, replaced and woken up deleted uploads that arrived after it. Until the guard is opened, a production repository cannot be purged on request. Its runs still expire after 90 days.

- [x] The deletes themselves are limited to documents that existed while the command owned the repository ([how](../adr/003-queue-and-worker.md#purge-and-reset)).
- [x] A test holds a delete, lets a second command take over, uploads new runs, releases the delete and finds the new runs and their scores intact.
- [x] A guard in the code enforces the restriction.
- [x] HS-211B found three schedules in which an upload that overlapped a purge lost its test names. Purge and reset are now [maintenance operations](../adr/003-queue-and-worker.md#purge-and-reset) without automatic takeover, and all three schedules were repeated (HS-211B-R1).
- [ ] **An independent review has verified HS-211B-R1.**
- [ ] There is a safe way to recover from another machine. Recovery, and clearing an upload whose process crashed, work only where that process ran. With a hosted API, one crashed upload would block purges of its repository for good.
- [ ] The operator's database user may read running operations (`inprog`), and nothing more than it needs.

Only when all of these are ticked may the constant be changed, in a reviewed commit of its own.

## Gates before the first deployment

**Verification**

- [x] HS-211B has reviewed HS-211A. It confirmed defects, which HS-211B-R1 corrects.
- [x] [HS-211B-R2](../reviews/hs-211b-r2-verification.md) verified R1 with remote destructive operations disabled.
- [x] The owner authorized the isolated private candidate workflow and its dependency audits within included usage ([prerequisites](release-candidate.md)).
- [ ] The [release-candidate workflow](../../.github/workflows/release-candidate.yml) has passed at the exact commit to be deployed. It covers:
  - [ ] the 14 live queue tests on the official `redis:8.2`, five times
  - [ ] a Redis server that really stops, and repeated worker crashes.
  - [ ] all 16 of these tests counted as passed by the gate, none skipped
  - [ ] the online dependency audit
  - [ ] SIGTERM on Linux

**Owner decisions**

- [ ] [Network access to Atlas](deployment.md#network-access). The earlier temporary entry has expired and is no solution.
- [ ] Railway plan and credit after the trial ends around 16 January 2027.

**Hosted setup** ([guide](deployment.md))

- [ ] Automatic deployment from `main` is off, or the steps before it are complete.
- [ ] Start commands use `node`. The present API service still uses `npm run start`.
- [ ] Separate `worker` service with 60 seconds of draining and `/health` as its check.
- [ ] Redis with password, private network, `noeviction` and a memory cap.
- [ ] Two database users, and the migration plan of the real database shows no blocker.
- [ ] `CORS_ORIGINS` is the dashboard's exact origin.
- [ ] An alert on `worker.status` at level `warn`, and on its absence.
- [ ] Hosted memory, cost and Atlas operations per second observed for 24 hours with one repository.
- [ ] The [hosted Action check](../integrations/github-actions.md#verify-the-action-on-github) has passed.

**Quarantine and root causes (HS-302)**

- [ ] An independent review has verified HS-302, and the owner has accepted [ADR-007](../adr/007-quarantine.md) with its deviation from the spec, and [ADR-008](../adr/008-root-cause-hypotheses.md).
- [ ] The migration has created the collections and indexes for quarantines and diagnoses. Migrate before the new API starts.
- [ ] Backups cover `quarantines`. Unlike scores, decisions cannot be computed again.
- [ ] The quarantine gate has passed a run on GitHub: one quarantined failure, one ordinary failure, and one with the API stopped.
- [ ] No language-model key is set until the owner has checked that the account is free of charge and has cleared a repository.

**Release completion (HS-303)**

- [x] The three Stage 2 queue changes are committed and merged.
- [x] The combined review covered HS-303 evidence, claims and demo isolation.
- [ ] The [release verification plan](release-verification.md) has passed: candidate, migration with a restored backup, hosted integration and load test.

## Closed under the HS-211B-R2 maintenance restrictions

- [x] R10 safe log fields · R11 failure listing beyond 200 · R12 local measurements · R13 schema upgrade rehearsal, including the HS-210 token field and branch index · R14 readiness and progress
- [x] Shutdown of both processes through their real entry points. On Windows a message stands in for the signal.
- [x] Settle ADR-003. Accepted on 26 Dec 2026 as a design decision.

R10–R14 are described in the [HS-209-R1 review](../reviews/hs-209-r1-review.md).
