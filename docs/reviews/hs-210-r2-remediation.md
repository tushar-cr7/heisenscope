# HS-210-R2 remediation report

26 December 2026 · Uncommitted working tree on `5198d15`, branch `hs-210-dashboard` · [Review being answered](hs-210-r1-review.md) · [ADR-006](../adr/006-dashboard-read-access.md) (still Proposed) · [HS-211 checklist](../operations/production-checklist.md)

**R1 to R6 are fixed.** This is the implementer's own verification; nobody independent has reviewed these changes. No dependency, index, schema or scoring rule changed. Production remains blocked.

## 1. Findings

| Finding | Cause | Correction |
|---|---|---|
| **R1** · A list link could show another job's decision | Detail returned one page of 200 scopes, and the browser fell back to the first | Detail takes `scope` and returns that one or `standing: null`, plus a paged list of all scopes. The first is chosen only when no scope is named. Paths and call identifiers are shown in the table, the list and the detail |
| **R2** · The API issued cursors it refused | The cursor held the whole scope name | It holds a SHA-256 digest of the scope. The review's case is now 183 characters, down from 2,853 |
| **R3** · Old upload time next to a fresh report | The time came from the branch list, on its own 60-second cycle | `summary.lastUploadAt` is read right after the standings |
| **R4** · Broken was described as failing every time | Wording | "Repeated failures on recent commits." The server's decision is unchanged |
| **R5** · Cursor suffixes and unused parameters accepted | `split` dropped extra parts; two routes did not check the query | A cursor must be exactly what the server would write. Every route refuses unlisted and repeated parameters |
| **R6** · Older branches silently missing | The picker ignored `truncated` | A notice and a **Branch name** field. A branch with no reports says so |

## 2. Before and after

The reproductions were run against the unchanged code first, then against the fix.

| Finding | Reproduction | Before | After |
|---|---|---|---|
| R1 | 201 jobs; follow the last row of the list | 200 scopes returned; clicked `job99`, shown `job0` | 201 listed; the clicked job is shown |
| R1 | Link to a scope that does not exist | Another scope's label shown | "Not available" |
| R2 | The review's long names, `limit=1`, follow `next` | 2,853 characters, page two 400 | 183 characters, page two 200 |
| R3 | Refresh the table after a new upload | Upload time stayed at the old value | New time shown, also when the branch list fails |
| R4 | Broken test with 7 earlier passes | "fails every time" | "Repeated failures on recent commits." |
| R5 | `next` + `.junk` | 200 with one row | 400 `INVALID_CURSOR` |
| R5 | `/branches?x=1&x=2`, `/branches?sort=name` | 200 | 400 `INVALID_REQUEST` |
| R6 | Truncated branch list | No notice, no way to type a name | Notice and name field |

The 201-scope regression test also opens **every** row and compares its scope, label and eligibility, with the first-ranked job holding a different decision from the last.

## 3. Verification

| Workspace | Passed before | Passed now | Skipped |
|---|---:|---:|---:|
| Shared | 241 | 242 | 0 |
| API, with real MongoDB 8.0.4 | 344 | 357 | 14 |
| Action | 84 | 84 | 0 |
| Web, including 2 end-to-end tests | 49 | 60 | 0 |
| **Total** | **718** | **743** | **14** |

- None failed in the final run. The 14 skipped tests need a live Redis.
- Lint, type checks in all four workspaces, the production build and `git diff --check` pass. The Action bundle is byte-identical.
- **Authentication, ingestion and isolation:** this round edited no file under `apps/api/src/ingest`, `db` or `admin`. Their suites pass, including cross-token refusal and identical 404 for foreign and nonexistent repositories.
- **Browser** (Chromium, production build): both same-named jobs opened from their rows; keyboard focus stayed on the chosen job; a missing scope showed no decision; 390 px without sideways scrolling; no token in any address; no storage or cookies; no console errors.

For the browser run only, a second same-named job and 501 branches were inserted straight into the disposable demo database. The automated same-name test uses real ingestion.

## 4. Changes

**ADR-006**, still Proposed:

- New decision: a link that names a scope gets that one or none.
- New sections for the test detail response, the pagination contract and upload freshness.
- Endpoint table: `scope` and `after` on detail, and strict parameters everywhere.

**Read service** (`apps/api/src/scoring/read.ts`), which HS-209 verified, so please look at it:

- `pick` returns one chosen standing from the same read.
- The cursor holds the scope digest and is accepted only in canonical form.
- **Ordering:** entries with equal status, score and test are now ordered by scope digest instead of scope name. Cursors issued earlier are refused.

**Screenshots** of what changed materially: [same-named jobs](hs-210-r2/same-named-jobs.png) · [unavailable scope](hs-210-r2/unavailable-scope.png) · [truncated branch list](hs-210-r2/truncated-branches.png), which also shows the new Broken wording and workflow paths. The [R1 captures](hs-210/) are kept as reviewed.

## 5. Remaining limitations

- "Not available" does not say whether a scope expired, was removed or never existed.
- An upload arriving between the two reads can show its time one refresh before it shows as pending.
- Each detail request still reads every score of the test; each list page still reads every score of the branch. Neither was measured at scale.
- A branch older than the newest 500 must be typed exactly. There is no search.
- The limitations in the [implementation report](hs-210-implementation.md#11-limitations) still apply.

## 6. HS-211 readiness

**HS-210 is ready for re-verification of R1 to R6, and HS-211 can start. Production is not ready.** All gates in the [checklist](../operations/production-checklist.md) remain open, including finding D, the live Redis tests, migrations on existing data, resource measurements, the dependency audit and R10 to R14.
