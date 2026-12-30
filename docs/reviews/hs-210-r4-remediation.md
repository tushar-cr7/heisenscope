# HS-210-R4 remediation report

26 December 2026 · Uncommitted working tree on `5198d15`, branch `hs-210-dashboard` · [Verification being answered](hs-210-r3-verification.md) · [ADR-006](../adr/006-dashboard-read-access.md) (still Proposed)

**The four findings are fixed.** This is the implementer's own verification; nobody independent has reviewed these changes. No dependency, index, schema or scoring rule changed. Production remains blocked.

## 1. Corrections

| Finding | Correction |
|---|---|
| **P1** · An empty or repeated `scope` showed the first job's decision | Only an address without `scope` may use the default. An empty, bare or repeated one is kept as `invalid`, which shows "not available" with no label, score or eligibility ([route.ts](../../apps/web/src/route.ts)) |
| **P3** · Impossible cursor positions returned 200 | The status index must be 0 to 4, the score 0 to 1 or -1, and -1 unless the status is current ([read.ts](../../apps/api/src/scoring/read.ts)) |
| **P3** · A repeated field after 1,000 separators was ignored | Every dashboard route refuses a query with more than 16 `&`-separated parts before validation ([router.ts](../../apps/api/src/dashboard/router.ts)) |
| **P3** · Duplicate identifiers were resolved silently | A selection that matches more than one standing returns none. Two equal ranking positions fail the request (500) instead of skipping an entry |

## 2. Before and after

The reproductions were added as tests and run against the unchanged code first.

| Reproduction | Before | After |
|---|---|---|
| Bookmark with `&scope=`, bare `&scope`, or repeated with a real ID first | "Current label" and "Eligible" for the first job | No decision |
| The same, reached from an eligible job | Decision stayed | Decision withdrawn |
| Repeated with the absent ID first, or `scope=zz` | No decision | No decision |
| Cursor positions `[99, 42]` and `[0, -100]` | 200 | 400 `INVALID_CURSOR` |
| `?branch=main`, 1,000 separators, `branch=other` | 200 for `main` | 400 `INVALID_REQUEST` |
| Selector test double accepting several standings | The last one | None |
| Test double giving every scope one digest | An entry could be skipped | The request fails |

A continuation whose source row was deleted still returns the remaining entries. This passed before and is now covered by the cursor test.

The duplicate cases use test doubles. No natural collision has been seen.

## 3. Verification

| Workspace | Passed before | Passed now | Skipped |
|---|---:|---:|---:|
| Shared | 242 | 242 | 0 |
| API, with real MongoDB | 357 | 363 | 14 |
| Action | 84 | 84 | 0 |
| Web, including 2 end-to-end tests | 60 | 72 | 0 |
| **Total** | **743** | **761** | **14** |

None failed. The skipped tests need a live Redis. Lint, type checks, the production build and `git diff --check` pass, and the Action bundle is byte-identical. The only visible change is one sentence in the "not available" notice, so there are no new screenshots and no new browser run.

## 4. ADR-006

It now says that a cursor is a position that outlives its row, lists which positions are accepted, and states that cursors are not signed: a well-formed invented one is accepted and only moves the page start within data the token can already read. It also records the invalid-selection rule and the query part limit.

## 5. Remaining limitations

- The server cannot prove that it issued a cursor.
- A duplicate public scope identifier would make both jobs unselectable. With no `scope`, the first in rank order is still shown.
- The limitations in the [R2 report](hs-210-r2-remediation.md#5-remaining-limitations) still apply.

## 6. HS-211 readiness

**Ready for re-verification of these four findings, after which HS-210 can be handed to HS-211. Production is not ready**, and the gates in the [checklist](../operations/production-checklist.md) are unchanged.
