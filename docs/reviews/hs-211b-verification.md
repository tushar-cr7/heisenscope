# HS-211B · Independent production readiness verification

27 December 2026 · Local `hs-210-dashboard` at `9917c3a3d9e6bb590ef003c5bbc20d9c626d7760` plus the uncommitted HS-211A changes. The checkpoint alone does not contain this candidate. [Preparation report](hs-211a-production-preparation.md) · [Checklist](../operations/production-checklist.md) · [Deployment guide](../operations/deployment.md)

**NO-GO for preparing and publishing this tree as a non-production release candidate. Finding D is rejected. Production remains blocked.** The original four-run loss is fixed for the tested sequence. A superseded purge can still remove the name of an accepted test. Migration can drop an index it promised to preserve. Worker readiness can miss a sustained stall. The proposed manual CI trigger also needs a default-branch plan.

Keep `DESTRUCTIVE_OPERATIONS_APPROVED = false`. Correct and retest the defects below before freezing a candidate. No remote access to the project, dependency audit, deployment, commit, push, workflow run, merge or infrastructure change was performed.

## Finding D

### Original scenario and independent controls

I used the API source exported from `9917c3a` and the working tree in separate disposable databases. I held the first matching MongoDB collection call **after** the ownership check, expired the operation by setting its lease to the epoch, completed the replacement, uploaded two failures and two passes on one commit, scored them and resumed the old call. I checked a second repository throughout.

| Suspended call | Checkpoint after resumption | HS-211A after resumption |
|---|---|---|
| Purge at `runs.deleteMany` | 4 runs became 0. The score still read current, flaky and eligible. The command reported `OPERATION_LOST` | 4 remained, score intact, 0 pending, `OPERATION_LOST` |
| Reset at `scores.deleteMany` | 5 retained runs, 1 score became 0, all 5 requeued, command reported success | 5 retained, score intact, 0 pending, `OPERATION_LOST` |

Both candidate controls also passed when the primary changed during the hold. Repository isolation held. The [19 fencing tests](../../apps/api/test/destructive-fencing.integration.test.ts) cover additional write positions, legacy rows, multi-page deletes and takeover. New admissions encountered `UNAVAILABLE` with a 30-second retry during an unfinished purge, including after expiry. Reset allowed ingestion. An interrupted operation retains the hold, a compatible retry can finish it, and operator resume does not clear it. A duplicate lookup can still return a retained result before the admission check.

[The mutation filters](../../apps/api/src/db/fence.ts) now include repository and captured IDs. Runs get a new ObjectId per new ingestion. Recreated state and scores use a new series epoch, failure rows use a creation token, and [reset requests](../../apps/api/src/scoring/recovery.ts) compare revisions. Independent `$in` lists test membership, not exact ID/stamp pairs. Safety depends on stamps never being reused for replacement rows. A majority confirmation after the read cannot protect an already issued write against stamp reuse.

### P1 · A superseded purge deletes a recreated identity

Reproduced on standalone MongoDB, a one-member replica set and a three-member set with an actual primary election. Only the upload and purge calls wrote evidence. A test hook delayed their database calls.

1. Start an upload of a **new** test in an empty repository. Hold `runs.insertOne` after the registry insert. The name now carries the upload's ObjectId.
2. Start purge A. Hold `tests.deleteMany` after its page and ownership confirmation. For the failover case, step down the primary here and verify the new primary differs.
3. Expire A and finish purge B. Both run and test counts are zero.
4. Release the upload. [`confirmTests` and `insertMissing`](../../apps/api/src/db/ingest-store.ts#L66) recreate the name using the **same** upload ID as `incarnation` (lines 106–118). The response is `stored`. Counts are 1 run, 1 test.
5. Release A. Its filter still matches. Counts become **1 run, 0 tests, 1 pending marker**. A then returns `OPERATION_LOST`. The raw execution survives, but its registry identity is gone.

Two additional schedules contradict the whole-upload guarantee in [ADR-003](../adr/003-queue-and-worker.md#purge-and-reset). Complete a purge between the run insert and `confirmTests` and the late confirmation restores a name alone (0 runs, 1 test). Alternatively, complete a purge before the run insert and inject an error on the second registry insert. Confirmation logs a warning, ingestion returns `stored` and an identical retry returns `duplicate` with 1 run and 0 tests.

Require a fresh stamp per actual registry creation and a durable way to coordinate admitted uploads, registry repair and purge completion. A fresh stamp alone leaves the latter two schedules open. Add regression tests for all three, including retries and primary changes. Stop and drain old binaries before any future cutover. They do not gain the new predicates by changing the schema.

### P2 · Expiry alone does not revoke ownership

Hold the first run delete, expire the lease, omit the successor and release. The candidate deleted the original run and derived state, removed the hold and returned success. [Renewal and release](../../apps/api/src/scoring/activity.ts#L123) require the ID alone. This is consistent with a lease that permits takeover, but fails the requested strict expiry criterion. I observed no fresh run loss in this control. Enforce expiry at the mutation boundary or obtain an explicit change to that requirement. Another pre-write check leaves the suspension window open.

**Guard verdict.** [The constant and checks](../../apps/api/src/db/destructive.ts) reject production mode, SRV, non-loopback seeds, routers and advertised remote members for purge, reset and rebuild. The CLI confirmations do not override them. Rebuild checks the connected database before changing it. An empty standalone `hello` member list passes, so local forwarding to a standalone cannot be ruled out by this check. Keep production credentials away from local rehearsal environments. This is a command safeguard, not database authorization. Elections above exercised orderly step-down, not every partition, ambiguous acknowledgement or retry. MongoDB documents [the scope of majority and causal guarantees](https://www.mongodb.com/docs/manual/core/read-isolation-consistency-recency/).

## R10–R14

| Item | Verdict | Evidence |
|---|---|---|
| R10 · Structured logging | Pass for reviewed paths | [Log boundary](../../apps/api/src/log.ts) allowlists error names and codes, validates stalled job IDs and filters nested values. The 30 log tests and startup redaction checks passed. Event names and count keys still rely on trusted callers. Keep token issuance output and authorized CLI metadata out of CI logs. |
| R11 · Failure pages | Pass with CLI change | [CLI test](../../apps/api/test/admin-scoring.integration.test.ts) returned 200, 200, 2 distinct entries out of 402, excluding 30 foreign entries. Consumers must read `{ failures, truncated, next }` and pass `--after` until `next` is null. The cursor encodes series and kind. It is portable between repositories, while the query independently enforces scope. Do not reuse cursors across repositories. |
| R12 · Resources | Local evidence accepted, hosted capacity open | Separate services are justified. Coverage and provider limits are below. |
| R13 · Migration | Partial, P2 | Supported fixture upgrades and restart checks passed. Index retirement exceeded the plan. |
| R14 · Progress and lifecycle | Partial, P2 | Schema conflict, Redis outage, heartbeat and shutdown checks passed. I reproduced a missed stall and a failed startup that left a live worker. |

### P2 · Worker can remain ready indefinitely with due work

Seed exactly 100 pending series, one run each. Use the real [reconciler](../../apps/api/src/scoring/reconcile.ts#L139), a dispatcher that accepts jobs without consuming them, and a controlled monotonic clock. Feed the pass counts into [ProgressTracker](../../apps/api/src/scoring/health.ts#L46) as the runtime does. Fourteen passes at 30-second intervals yielded `100, 0` seven times. The empty end-of-page seek resets the stall timer. At 390 seconds there were 100 pending, no progress, `stalled=false` and `ready=true` with other facts healthy. The 15-minute backlog warning is independent. Track demand over a complete sweep and test exact page multiples. This was a component reproduction, without live Redis.

### P2 · Health listener failure leaves the worker running

Reserve a loopback port, set `WORKER_HEALTH_PORT` to it and start [worker.ts](../../apps/api/src/worker.ts#L19) with disposable MongoDB and an unavailable local Redis port. Startup logged failure. After 3.8 seconds the process had no exit code and one live heartbeat. The runtime starts before bind, and setting `process.exitCode` leaves its active handles open. Bind before consuming or close the runtime on listener failure. Verify prompt nonzero exit and heartbeat removal.

## Migration and rollback

Independent before/after comparisons included all existing run fields, repository documents with token records, registry rows and recomputed series IDs. All second applies had zero steps. Counts are fixture observations.

| Source | Repositories | Upload / read tokens | Runs / test identities | Pending before → after | Steps |
|---|---:|---:|---:|---:|---|
| `382900f` | 2 | 2 / 0 | 16 / 4 | 16 → 16 | schema, identities |
| `5198d15` | 2 | 2 / 0 | 18 / 4 | 3 → 3 | schema |
| `9917c3a` | 2 | 2 / 2 | 18 / 4 | 3 → 3 | schema |

The [migration suite](../../apps/api/test/migrate.integration.test.ts) also compared clean indexes and validators, checked refusal for invalid source rows and live workers, and resumed the reconstructed HS-207 layout after each of five boundaries. That layout is synthetic. The local rebuild requests scoring before removing obsolete derived rows. It is unavailable remotely.

**P2 · Migration drops an unmanaged index.** Restore `382900f`. Add hidden `runs.series_recent` on `{repoId:1,variant:1,workflow:1,job:1,executedAt:-1}` and `scores.my_custom_index` on `{repoId:1,t:1}`. Plan had zero blockers, proposed retiring only `runs.series_recent` and explicitly listed the custom index as unmanaged. Apply removed both. [Inspection](../../apps/api/src/db/migrate.ts#L82) ignores retired-index options and [execution](../../apps/api/src/db/migrate.ts#L112) drops every retired key pattern whenever any qualifies. This path can run without rebuild approval. Require full option matching and revalidation of only the planned names before removal. Block unexpected definitions. No source document loss was observed.

**Rollout is conditionally compatible with the guard.** On disposable loopback with `NODE_ENV=production`, `plan --yes`, `apply --yes --database heisenscope` and re-plan succeeded for empty and checkpoint databases. The unreleased layout required approval and remained disabled even with the rebuild flag. No remote database was inspected. Stop on blockers, rebuild, unfinished operations or any retirement until corrected. Review unmanaged indexes. Quiesce writers including old APIs, verify a consistent backup by restoring to isolation, check available space and operator permissions, then compare source rows, pending markers, indexes and an empty re-plan before reopening writes. A plan can exit successfully with blockers. Inspect the JSON.

**Application rollback only.** Prefer fixing forward. Stop the worker if necessary and preserve pending work. With candidate data, the exported `06866bb` application (`git show 06866bb:apps/api/src/app.ts`) served health/readiness 200 and a small upload 404, with the repository, runs and tests unchanged. Its source only pings MongoDB. It is a possible maintenance response with ingestion explicitly unavailable. Large requests may hit its body limit first. Its readiness does not certify ingestion. Verify the actual historical artifact, configuration and traffic controls before use. Retention TTLs continue. At `9917c3a` an immediate repeat of a test name succeeded, but aging its registry timestamp two days forced a refresh and produced `DATABASE_ERROR`. Do not use an earlier ingesting version as fallback. **No database downgrade is verified.** Never overwrite accepted evidence with a pre-upgrade snapshot. Reconcile later writes in isolation before any separately approved recovery.

## Verification record

Windows, Node 24.12.0, Vitest 4.1.12, cached MongoDB 8.0.4 from the [previously checksum-verified distribution](hs-209-r4-remediation.md). New server directories and ports, loopback only. No existing database or credential file was used. Temporary hooks and probes were separate from the application.

| Execution | Result |
|---|---|
| Standalone, two Vitest workers | **207 passed**, 0 failed, 0 skipped in 10 files, 49.79 s |
| One-member replica set, fencing, migration and scoring recovery repeated | **86 passed**, 0 failed, 0 skipped, 33.53 s. These repeat part of the 207 |
| Independent probes | Results above. Two step-down controls passed. A third immediate step-down timed out before changing primary, so I repeated the overlap case on a fresh three-member set and verified the primary changed |
| Workflow and bundle | Both YAML files parsed with `js-yaml` 3.14.1 safe loader. Manual Actions review below. In-memory esbuild with the Action build options matched the tracked file byte for byte. `git diff --check` passed |
| Outstanding | No trusted local Redis or Docker available for these tests. All 16 live cases, native Linux SIGTERM, online audits and hosted execution remain open. No independent rerun of the full 899, lint, typecheck or production build |

For the standalone selection, use the built shared workspace and only a newly created disposable loopback `MONGODB_TEST_URI`. From `apps/api` run

```powershell
node ../../node_modules/vitest/vitest.mjs run --maxWorkers=2 `
  test/destructive-fencing.integration.test.ts test/destructive-guard.test.ts `
  test/migrate.integration.test.ts test/log.test.ts test/health.test.ts `
  test/worker-runtime.integration.test.ts test/process.integration.test.ts `
  test/admin-scoring.integration.test.ts test/scoring-recovery.integration.test.ts test/config.test.ts
```

## Release-candidate workflow

**Static syntax and job wiring pass. Hosted acceptance is open.** No `actionlint` binary or GitHub parser run was available. [Release candidate](../../.github/workflows/release-candidate.yml) calls [CI](../../.github/workflows/ci.yml) by relative path with `workflow_call`, which selects [the caller's commit](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_iduses).

- **Verify** uses Ubuntu, Node 24, `npm ci`, lint, typecheck, the root all-workspaces tests including migration and reference fixtures, then the production build with `VITE_API_URL=https://api.example.invalid` and an exit-on-diff check of `actions/upload/dist/index.js`. The regular suite runs 14 live cases and intentionally skips the two Docker restart cases.
- **Redis** uses a fresh job with its own [official Redis 8.2](https://hub.docker.com/_/redis) and [MongoDB 8.0](https://hub.docker.com/_/mongo) services, health checks and published ports. Both jobs use `MONGODB_TEST_URI=mongodb://127.0.0.1:27017` and `REDIS_TEST_URL=redis://127.0.0.1:6379` on [hosted runners](https://docs.github.com/en/actions/tutorials/use-containerized-services/use-docker-service-containers). Tests use unique databases and queue prefixes, check emptiness and protect unrelated keys. The dedicated job runs all 14 five more times, then passes [`job.services.redis.id`](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#job-context) as `REDIS_TEST_CONTAINER` to the two real restart/crash tests. They stop only that container. They skip if the ID is missing. Require positive pass counts in logs. A green skip is insufficient. No replica election is covered by CI.
- **Audit** checks production at moderate, all dependencies at high and registry signatures after a script-free install. Later steps run unless cancelled. The outstanding permission restriction applies before dispatch or push because [`npm ci` can submit audit data by default](https://docs.npmjs.com/cli/v11/commands/npm-ci/#audit). No audit was attempted.
- **Access and output** Both workflows grant `contents: read` only, without inherited secrets, deployment steps, environments or artifact uploads. Logs include synthetic data, image identity, versions and dependency findings. npm caching is enabled. The runner still has a read token. Prefer `persist-credentials: false` on checkout, [immutable action SHAs](https://docs.github.com/en/actions/reference/security/secure-use#using-third-party-actions) and verified image digests. Current tags float. Keep debug logging off. Never attach environment dumps, registry credentials, database files or raw operator output.

### P2 · Branch-only dispatch does not bootstrap the gate

The cached `origin/main` points to `06866bb` and contains only `ci.yml` under workflows. Local `main` is different. Verify the actual default remotely later. If it still lacks `release-candidate.yml`, pushing a branch runs normal CI but cannot register this manual workflow. [GitHub requires the workflow on the default branch and write access](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow). `--ref` selects a branch after registration. A branch push can also [create a Vercel preview](https://vercel.com/docs/deployments/environments#preview-environment). The YAML alone cannot rule out external deployments.

### Exact later procedure for isolated remote CI

**Do not run now.** After fixes, independent retest and explicit approval for publication, history transfer and npm audit, use an owner-approved empty private GitHub repository isolated from production. This is a proposed route. It requires no change to the original default branch.

1. Confirm the account, repository name, write and workflow-file push rights, Actions dispatch rights, remaining included Linux minutes and zero paid overage. Verify no Railway, Vercel, other deployment apps, webhooks, organization secrets, self-hosted runners or production environments apply. Keep Actions disabled for the first push. Require an authorized, reviewed commit containing all intended currently untracked files. Review the entire outgoing history for secrets. `atlas-credentials.env` is excluded by `.git/info/exclude` only. Never force-add it or publish a workspace archive.
2. From a clean checkout of that future commit with authenticated Git and GitHub CLI, set the two placeholders and publish only the named branch. These PowerShell commands target the isolated repository explicitly.

```powershell
$repo = 'OWNER/EMPTY-PRIVATE-CI-REPO'
$sha = 'REVIEWED-40-CHARACTER-SHA'
$branch = 'rc/hs-211b'
gh auth status
if ($LASTEXITCODE -ne 0) { throw 'Check GitHub login' }
if ((git rev-parse HEAD) -ne $sha -or (git status --porcelain)) { throw 'Wrong or dirty checkout' }
git show --stat --oneline $sha
git ls-tree -r --name-only $sha -- .github/workflows
$target = gh api "repos/$repo" | ConvertFrom-Json
if (!$target.private -or $target.fork) { throw 'Check isolation' }
$url = "https://github.com/$repo.git"
$refs = git ls-remote $url
if ($LASTEXITCODE -ne 0 -or $refs) { throw 'Expected an empty repository' }
git push --no-follow-tags $url "${sha}:refs/heads/$branch"
if ($LASTEXITCODE -ne 0) { throw 'Push failed' }
```

3. Confirm `rc/hs-211b` is the isolated repo's default branch. Enable Actions there only, allow the reviewed GitHub-owned checkout/setup-node versions and local workflow, choose read-only default workflow permissions and disable PR creation/approval. Use GitHub-hosted Ubuntu. Confirm the release workflow is active. Dispatch **once** with [GitHub's workflow API](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event) and verify its returned run ID.

```powershell
if ((gh api "repos/$repo" --jq .default_branch) -ne $branch) { throw 'Wrong default' }
if ((gh api "repos/$repo/git/ref/heads/$branch" --jq .object.sha) -ne $sha) { throw 'Wrong SHA' }
$wf = "repos/$repo/actions/workflows/release-candidate.yml"
if ((gh api $wf --jq .state) -ne 'active') { throw 'Workflow unavailable' }
$id = gh api --method POST -H 'X-GitHub-Api-Version: 2026-03-10' "$wf/dispatches" -f "ref=$branch" --jq .workflow_run_id
if (!$id) { throw 'Inspect Actions before any retry' }
do {
  Start-Sleep -Seconds 15
  $run = gh api "repos/$repo/actions/runs/$id" | ConvertFrom-Json
  if ($run.head_sha -ne $sha -or $run.event -ne 'workflow_dispatch') { throw 'Wrong run' }
} until ($run.status -eq 'completed')
gh run view $id --repo $repo --json url,headSha,conclusion,jobs
if ($run.conclusion -ne 'success') { throw 'Gate failed' }
gh run view $id --repo $repo --log
```

4. Inspect all three job results and test counts, image identity, migration, Linux signal, bundle and audit output. Record the run URL, exact SHA, resolved versions and sanitized counts. Require all 16 distinct Redis cases including every repeat, no unexpected skips, and no deployments. Any changed commit needs a fresh run. If the original repository later already has the dispatcher and independent confirmation excludes automatic deployment, `gh workflow run release-candidate.yml --repo OWNER/REPO --ref rc/hs-211b` is the equivalent trigger there. Do not dispatch twice.

## Resource and deployment assessment

**Separate API, worker and private Redis are justified. Hosted memory headroom is unproven.** The [benchmark](../../apps/api/bench/run.ts) used built Node processes, a 256 MiB old-space limit, local MongoDB and a queue substitute. The [probe](../../apps/api/bench/probe.mjs) samples RSS every 50 ms in MiB and can miss peaks while JavaScript is busy. Heap limits exclude native memory. Synthetic histories, raised 350 MB repository quotas, repeated scoring of the same upload, warm caches and a 40-second mixed run cannot establish sustained capacity. Redis, WAN, hash-heavy reports and repeated large refreshes under load remain unmeasured.

| Area | Assessment |
|---|---|
| Memory and CPU | Reported peaks 316 / 290 MiB imply 196 / 222 MiB nominal room **if** the limit is 512 MiB. Mixed peaks of 281–287 and 275–284 already sum above 512, though peaks may differ in time. Combined-process load was never measured. API CPU reached 1.26 cores. A 1-vCPU service can throttle. |
| Reads and pressure | Local eight-reader list p95 was 545–606 ms dense and 2.8–3.0 s sparse, with 2/120 refusals in one round. Four concurrent large uploads reached 1.59 s p95. Measure latency, 503s, backlog age, memory and restarts together over at least 24 hours on synthetic data. |
| Supervision | One API for process-local quota accounting, one worker. Use direct `node` commands from the guide, verify PID and signal delivery, prevent overlapping API writers during replacement. SIGINT/SIGTERM deadlines are 10/45 s. Verify proposed 15/60 s draining, worker health port and actual overlap. Windows used IPC. Local 26–27 s jobs do not bound hosted drain time. Use `/health` for liveness, monitor `/ready`, worker warnings and silence separately. Check [continuous health checks](https://docs.railway.com/deployments/healthchecks) and [restart limits](https://docs.railway.com/deployments/restart-policy). |
| Redis | Budget roughly four persistent connections across dispatchers and the worker including its [blocking connection](https://docs.bullmq.io/guide/connections), plus inspection and reconnects. Require private authenticated transport, TLS off the approved private network and [`noeviction`](https://docs.bullmq.io/guide/going-to-production). Check ACLs, reconnection and OOM behavior. The 64 MiB cap and restart without persistence require verification. |
| MongoDB | Pools of 12 and 5 exclude monitoring and other clients. The reported 24 connections are local. [Atlas Free](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/) lists 500 connections, 0.5 GB including indexes, 100 operations/s and 10 GB each direction per rolling seven days. The 400,000,000-byte guard caches per database for 30 s. The 50 MiB repository default excludes scores and indexes. Reserve space for both, migrations and TTL lag. Scoring 2,000/10,000 tests at one operation per test suggests 20/100 s before contention. Bulk accounting and transfer cost remain unverified. |

### Zero-cost options and outstanding decisions

- **Controlled rehearsal** on existing trusted hardware with disposable MongoDB and official Redis, or a separate Atlas Free test project using [expiring, verified /32 entries](https://www.mongodb.com/docs/atlas/security/ip-access-list/) for each actual egress IP. Recheck on every restart. This cannot establish durable Railway access.
- **Potential durable route** using existing owner-managed always-on compute with stable narrow egress to Atlas Free, or a verified existing private egress gateway. Confirm ownership, network policy, TLS, patching, backups, availability and no incremental cost. A separate private local database on maintained hardware is another option if the owner can provide recovery and supervision.
- **Conditional Railway Free** only if secure stable egress and recurring included usage are verified. [Free limits](https://docs.railway.com/pricing/free-plan) list three services, 0.5 GB each and $5 monthly usage. At [published rates](https://docs.railway.com/pricing/plans) the two idle processes alone suggest roughly $1.50/month of RAM before Redis, CPU and egress. Polling can prevent sleep. Confirm actual post-trial entitlement, service slots, spend cap and usage. [Static outbound IPs](https://docs.railway.com/networking/static-outbound-ips) require Pro. No paid plan, promotional credit, broad allowlist or project-admin credential in the application is proposed.

The owner must confirm a viable host and egress path, exact account allowances, database roles and restore capability, monitoring responsibility, dashboard origin and deployment isolation. No secure, durable hosted route at zero cost has been established. **A future successful CI run verifies only that commit. It does not authorize a merge, opening the guard or deployment.**
