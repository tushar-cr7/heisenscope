# HS-210 implementation report

26 December 2026 · Uncommitted working tree on `5198d15`, branch `hs-210-dashboard` · [ADR-006](../adr/006-dashboard-read-access.md) (Proposed) · [Running the dashboard](../operations/dashboard.md) · [HS-211 checklist](../operations/production-checklist.md)

**The dashboard works end to end on a local computer: a report is uploaded, scored, read through the API and shown.** This is the implementer's own verification; nobody independent has reviewed it. Redis and BullMQ were not part of the demonstration. Production remains blocked.

## 1. Local checkpoint

The verified HS-205 to HS-209 work was committed before HS-210 began. `main` is still at `382900f`. Nothing was pushed or deployed.

| Commit | Content |
|---|---|
| `023daa0` | Scoring model v1 and workflow identity |
| `91c4187` | GitHub Actions upload step, including its `dist` bundle |
| `bf4c5ec` | Separate scoring worker and safe reads |
| `fea9488` | Scoring, queue and Action decisions with their reviews |
| `5198d15` | ADR-003 accepted |

The commits contain no credential files, databases, logs or benchmark output. One review contained a local user path, which was redacted before the commit. The HS-210 work is not committed, so that it can be reviewed first.

## 2. ADR-003

[ADR-003](../adr/003-queue-and-worker.md) is **Accepted**. It records the design decision and approves no deployment. Every production restriction is kept, including the ban on production purge and reset until finding D is resolved.

## 3. Views

| View | What it shows |
|---|---|
| **Connect** | Entry of a read token, with a clear message when it is refused |
| **Branch overview** | Totals per label and evidence state, a composition bar, waiting uploads, time of the read and of the last upload |
| **Tests** | Ranked table with filters for label and evidence state, and pages |
| **Test detail** | The decision and its reason, each workflow and job, current and earlier environments, failure rate with 95% credible interval, sensitivity bounds, counts, exclusions, dates and model version |

Loading, empty, refused, rate-limited and unreachable states are covered. After a failed refresh the last results stay visible, lose their colours and are marked as possibly outdated.

![Branch overview with totals and ranked tests](hs-210/02-overview.png)

## 4. API and authorization

Four `GET` endpoints under `/v1/repositories` serve repositories, branches, tests and one test. [ADR-006](../adr/006-dashboard-read-access.md#endpoints) lists parameters and errors.

- A read token (`hsr_…`) covers one repository and cannot upload. An upload token (`hsc_…`) cannot read.
- The token decides which repository is read. Another repository gives the same 404 whether or not it exists.
- Only the SHA-256 hash of a token is stored. The browser keeps the token in the memory of the tab, never in an address or browser storage.
- Reads have their own rate limit, so a dashboard cannot use up the upload allowance.

## 5. Read contract

- All standings come from `readTestScores(db, repoId, query)`. The dashboard API never queries scores itself.
- Totals and rows on one screen come from the same read, so they cannot contradict each other.
- Only a `current` standing has a label, score or quarantine eligibility. The API and the browser both check responses against one schema, and the browser rejects a response that breaks this rule.
- The browser calculates no classification.
- One addition to the read service: it also returns the stored model version and window start. Decisions, counts, order and filters are unchanged.

## 6. Screenshots

Taken from the production build in Chromium with synthetic data: [connect](hs-210/01-connect.png) · [overview](hs-210/02-overview.png) · [flaky test](hs-210/04-flaky-detail.png) · [pending test](hs-210/05-pending-detail.png) · [pending branch](hs-210/06-pending-overview.png) · [historical test](hs-210/08-historical.png) · [narrow screen](hs-210/10-mobile.png) · [server unreachable](hs-210/12-outage.png)

![A pending test, whose earlier label is shown only as history](hs-210/05-pending-detail.png)

## 7. Local demonstration

Real: HTTP ingestion, MongoDB 8.0.4, the scoring processor, the read API and the page. **Replaced: the queue, by a stand-in inside the same process.**

| Step | Broken | Flaky | Unknown | Stable | Pending | Incomplete | Historical |
|---|---:|---:|---:|---:|---:|---:|---:|
| Start | 1 | 2 | 4 | 11 | 0 | 1 | 2 |
| Newer report from a new environment | 0 | 0 | 0 | 0 | 18 | 1 | 2 |
| Scored | 0 | 0 | 18 | 0 | 0 | 1 | 2 |
| Next run of the usual environments, scored | 0 | 2 | 4 | 12 | 0 | 1 | 2 |

In the third step one pass in a new environment is too little evidence for a label. In the last one the formerly broken test has passed, and the model calls it stable.

Also checked in the browser: opening a test by keyboard only, fast switching between repositories without rows from the wrong one, no token in any requested address, no storage or cookies, the token gone after a reload, 390 px width without sideways scrolling, and an outage with recovery.

## 8. Tests

| Workspace | Passed | Skipped |
|---|---:|---:|
| Shared | 241 | 0 |
| API, with real MongoDB | 344 | 14 |
| Action | 84 | 0 |
| Web, including 2 end-to-end tests | 49 | 0 |
| **Total** | **718** | **14** |

None failed in the final run. The 14 skipped tests need a live Redis. Before HS-210 the suite had 635 passing and the same 14 skipped. Lint, type checks and the production build pass.

- **Safety checks tested by breaking them.** Six guards in the browser code were removed one at a time. A test failed each time.
- **Two timeouts in an earlier run.** With eight jobs in parallel, one unchanged Action test and one new API test exceeded 5 seconds. Both pass at lower load. The block with the new test now allows 30 seconds.
- **A defect found in the browser.** Fast repository switching caused a real 503. Reads now wait up to 2 seconds for a free slot, and a test covers it.

## 9. Files and dependencies

**No dependency was added or updated.** The Action bundle is byte-identical.

| Area | Files |
|---|---|
| Shared contract | `packages/shared/src/dashboard/contract.ts` |
| Read API | `apps/api/src/dashboard/` |
| Tokens and storage | `apps/api/src/admin/repo.ts`, `apps/api/src/db/` |
| Shared authentication and limits | `apps/api/src/ingest/{auth,limits,router}.ts` |
| Read service, additive only | `apps/api/src/scoring/read.ts` |
| Dashboard | `apps/web/src/` |
| Demo server | `apps/api/test/dashboard-server.ts` |
| Documents | ADR-006, dashboard guide, spec amendment, two HS-211 checklist items |

**Database changes:** an optional field `repos.readTokens` with a unique index, and an index `branch_uploads` on `runs`. They have not been applied to a database that already holds data.

## 10. Start it locally

This needs Node 24 and a MongoDB 8 on the same computer.

```bash
npm ci

# Terminal 1. PowerShell: $env:MONGODB_TEST_URI = "mongodb://127.0.0.1:27017"
export MONGODB_TEST_URI=mongodb://127.0.0.1:27017
npm run demo:dashboard -w @heisenscope/api

# Terminal 2
npm run dev -w @heisenscope/web
```

Open <http://127.0.0.1:5173> and enter a read token printed in terminal 1. The [guide](../operations/dashboard.md) explains the demo commands and how to use your own data.

## 11. Limitations

**Product**

- No sorting by column and no search by name, because the read service has one order.
- Broken tests usually have a low flakiness score and rank low. There is a filter for them.
- Environments appear as a short digest, because the Action sends no readable name.
- One token covers one repository, and it must be entered again after a reload.
- Failure messages are not shown, because they may contain sensitive text.
- No flip timeline, guest mode, root causes or quarantine list.

**Performance**

- Every page reads all scores of the branch. HS-209-R2 [measured](hs-209-r2-remediation.md#performance) 0.13 s for 1,000 tests in 3 environments and up to 2.9 s for 20,000 in 5. The new API was not measured at that size.

**Not verified**

- Live Redis, BullMQ and the separate worker process together with the dashboard.
- Any hosted environment.
- The index and schema upgrade on existing data.
- Success of the `add-read-token` command itself, which contacts GitHub. Its storage step is tested, and `revoke-read-token` was run.
- Browsers other than Chromium, and screen readers.
- Detector accuracy. The scores are not calibrated.

## 12. HS-211 readiness

**HS-210 is ready for independent review, and HS-211 can start. Production is not ready.**

The review should concentrate on token separation, the changes to shared authentication and limits, and ADR-006.

These HS-211 gates remain open:

1. Finding D: a suspended destructive command after a takeover.
2. The 14 live Redis tests, on a trusted Redis build.
3. Schema and index migrations on existing data (R13), now including those of HS-210.
4. Resource measurements with the API and worker together (R12), now including the read API.
5. Log field names (R10), failure listing beyond 200 (R11) and readiness that notices missing progress (R14).
6. The online dependency audit.
7. `CORS_ORIGINS` set to the exact address of the dashboard.
