# Verification of the combined release candidate

Plan for the candidate that joins the Stage 2 deployment work with HS-301, HS-302 and HS-303. See the release report for measured results and the [production checklist](production-checklist.md) for remaining gates. It adds to the [production checklist](production-checklist.md) and the [rollout](deployment.md#rollout), and each step that publishes, deploys or sends data needs the owner's approval.

## 1. Assemble the candidate

1. The Stage 2 checkpoint on `hs-211-stage2` includes `apps/api/src/queue/inspect.ts`, `apps/api/test/queue.test.ts` and `apps/api/test/queue.integration.test.ts`. Verify that the combined tree contains all three. Details are in the [handoff](stage2-handoff.md).
2. Squash the combined implementation onto the current public main. Rebuild both Action bundles and check that `git diff` on `actions/*/dist` is empty.
3. One reviewed commit holds everything. Every step below uses its full SHA.
4. Locally: `npm ci`, lint, type checks, all tests, builds, `node eval/src/freeze.ts check` and the [evaluation checks](../../eval/README.md#reproduce).
5. Run the [release-candidate workflow](release-candidate.md). The live Redis tests must all pass, none skipped.

## 2. Configuration

| Variable | Service | Release value |
|---|---|---|
| Existing variables | API, worker | As in [deployment](deployment.md#variables) |
| `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY` and `*_MODEL` | API | **Unset** for the first release |
| `LLM_DAILY_CALLS` | API | `0` for the first release |
| `VITE_API_URL` | Dashboard | The API's HTTPS address |

The demo at `?demo` needs no setting. It is part of the dashboard's static files and calls no server.

A language model is turned on later, separately: an account without billing, the provider's terms read, `eval` [measured](../../eval/rootcause/llm-protocol.md), one repository cleared with `allow-disclosure`, then `LLM_DAILY_CALLS` above 0.

## 3. Database migration and backups

HS-302 added the collections `quarantines`, `diagnoses` and `diagnosis_usage`. HS-303 adds no collection or index.

| Step | Do | Pass |
|---|---|---|
| Plan | `admin:migrate -- plan --yes` with the operator user | No blocker and no `rebuild` step |
| Backup before | Stop writers, then `mongodump` the database | The dump restores into a local database |
| Apply | `admin:migrate -- apply --yes --database <name> --writers-stopped` | A second `plan` shows nothing to do |
| Start | New API and worker, after the migration | `/ready` is 200 with `schema: "ready"` |

What to back up:

| Collections | Why |
|---|---|
| `quarantines` | Decisions and their history. **Cannot be computed again** |
| `repos` | Registrations and token hashes |
| `runs`, `tests` | Reports and test names. They expire after the retention period |
| Others | Derived or counters. They can be rebuilt or lost |

Atlas Free has no supported backup, so schedule `mongodump --collection` for `quarantines` and `repos` after registrations and decisions, keep it where only the owner can read it, and **restore it once** into a local database before relying on it. A dump holds token hashes and names; never commit it.

Follow the [rollback matrix](deployment.md#rollback). The public foundation at `06866bb` has no ingestion endpoint. Preserve stored data and quarantine history. Never run an incompatible intermediate build against the upgraded schema.

## 4. Integration on hosted services

Use the public Flaky Zoo and one fresh public repository (specification F1). Pin the Actions to the candidate's SHA.

| # | Do | Expect |
|---|---|---|
| 1 | The [hosted upload check](../integrations/github-actions.md#verify-the-action-on-github) | As listed there |
| 2 | Upload until a zoo test is `flaky`, open it in the dashboard | Score, environments, run-by-run view and excerpts match the job logs for three runs |
| 3 | Quarantine it with a management token | History names the operator. A read token cannot do this |
| 4 | Add the gate; make only that test fail | Job passes, `result: suppressed`, warning names the test |
| 5 | Make another test fail as well | Job fails, `NOT_QUARANTINED` |
| 6 | Stop the API, make the quarantined test fail | Job fails, `UNAVAILABLE`. An upload error does not hide the test failure |
| 7 | Stop the worker, make the quarantined test fail | Job fails after the wait, `NOT_SCORED_IN_TIME`. Start the worker again |
| 8 | Release the quarantine, make the test fail | Job fails |
| 9 | A pull request from a fork | Upload and gate skip secrets; the failure stands |
| 10 | Open `?demo` on the hosted dashboard with the browser's network panel | No request to the API |
| 11 | Read the dashboard with a token of another repository | 404, the same as for a repository that does not exist |

Record run addresses and SHAs in the release notes, then revoke every token used.

## 5. Load test of `/ingest`

The specification asks for a k6 test with p95 latency at a stated rate. k6 is not installed on the development computer, and no script has been written or run.

**Local first** (already available, no network): `npm run bench -w @heisenscope/api -- ingest`, then `-- mixed`, against a disposable MongoDB. It measures this computer, not the hosted service.

**Hosted:**

- **Separate database and service.** Purge is disabled on remote databases, so load data would stay until it expires and would use the 400 MB allowance. Never load the production database.
- Register a repository for the test only, and revoke its token afterwards.
- Every request needs its own `runId` or `uploadKey`, or it is answered as a duplicate and measures nothing.
- Atlas Free throttles above 100 operations per second. Choose rates from the operations per upload that the local bench reports, and record throttling.

| Stage | Load | Duration | Passes if |
|---|---|---|---|
| Baseline | 1 upload a second, 500 tests each | 5 min | No 5xx, p95 recorded |
| Expected peak | 5 uploads at once, 500 tests each | 5 min | No 5xx or lost upload |
| Large reports | 1 upload every 5 s, 10,000 tests | 5 min | API memory stays under its limit, no restart |
| Over the limit | Ramp until 429 or 503 appears | 10 min at most | Refusals carry `Retry-After`; service recovers within a minute |
| Recovery | Stop the worker under load, then start it | 10 min | `pendingUploads` returns to 0, every stored upload scored |

Report p50, p95, p99, the request rate, status counts, memory, restarts and the database's operations per second, with the commit, region and plan. Put only measured figures into the README.
