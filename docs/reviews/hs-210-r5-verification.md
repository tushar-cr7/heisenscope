# HS-210-R5 final verification and local checkpoint

**GO for HS-211 preparation.** All four remaining [R3 findings](hs-210-r3-verification.md) passed targeted verification against the [R4 changes](hs-210-r4-remediation.md) on `hs-210-dashboard`. [ADR-006](../adr/006-dashboard-read-access.md) is accepted. No blocker remains in this review scope.

## Results

| Finding | Verdict | Verified behaviour |
| --- | --- | --- |
| Explicit invalid scope | Pass | Empty, bare, malformed and repeated selections displayed the unavailable notice. Cold bookmarks and navigation from both a default and an explicitly eligible job left no selected decision, score, eligibility or current job link. Both orders of real and missing IDs passed. Only omission permits the default. [Parser](../../apps/web/src/route.ts#L24) · [Rendered cases](../../apps/web/test/TestDetail.test.tsx#L203) |
| Cursor positions and continuation | Pass | The original 99/42 and 0/−100 positions returned 400 INVALID_CURSOR. Fractional and out-of-range status indices, out-of-range scores and non-current numeric scores also failed. Current scores at 0 and 1, intermediate scores and the −1 sentinel passed. After deleting the source row and changing the limit from 1 to 100, the continuation returned exactly the other two tests in order. [Reader](../../apps/api/src/scoring/read.ts#L100) · [HTTP regression](../../apps/api/test/dashboard.integration.test.ts#L299) |
| Excessive query parts | Pass | All four routes rejected excess parts before dispatch. On the list, branch=main followed by 15 ampersands returned 200, while 16 returned 400. After 1,000 separators, a duplicate branch, an encoded duplicate and an unknown key each produced 400 INVALID_REQUEST. An escaped ampersand inside a value remained data. [Router](../../apps/api/src/dashboard/router.ts#L48) · [Boundary tests](../../apps/api/test/dashboard.test.ts#L146) |
| Ambiguous selection and ranking | Pass | A unique match selected its own job. Two and three matches left no selection. An explicit scope uses only that selection, so ambiguity yields a null standing. Equal full positions failed at limits 1, 2 and 50 before a continuation could skip a tied job. The HTTP error boundary maps the reader error to a generic 500. The collision cases used test doubles. [Reader](../../apps/api/src/scoring/read.ts#L221) · [Detail](../../apps/api/src/dashboard/service.ts#L93) · [Ambiguity tests](../../apps/api/test/scoring-ambiguity.integration.test.ts) |

**Unsigned v1.0 positions are accepted under the technical lead's decision.** I submitted canonical positions using the original query prefix and valid numeric values. They advanced within the authorized query. Reusing the issued cursor across branch, status, classification or list/detail boundaries returned 400. The same token targeting a different repository received 404. Authentication and repository matching precede cursor handling. The prefix checks query association and conveys no access rights. [Query binding](../../apps/api/src/dashboard/service.ts#L60) · [Authorization](../../apps/api/src/dashboard/router.ts#L38)

## Targeted runs

**38 passed, zero failures.** The selected API and web runs excluded 57 unrelated cases by name. Independent HTTP assertions above are additional checks. MongoDB 8.0.4 ran on loopback with disposable fixtures. Web rendering used jsdom.

| Selection | Passed |
| --- | ---: |
| API dashboard boundary, dashboard HTTP integration and scoring ambiguity | 17 |
| Web address and test-detail regressions | 21 |

From the repository root with MONGODB_TEST_URI pointing to a disposable local instance, the selections were:

```powershell
node node_modules/vitest/vitest.mjs run --root apps/api test/dashboard.test.ts test/dashboard.integration.test.ts test/scoring-ambiguity.integration.test.ts -t 'ambiguous scopes|parameter count|positions the reader|cursor|credentials|missing or retired|takes no parameters|validated parameters' --maxWorkers=2 --testTimeout=60000
node node_modules/vitest/vitest.mjs run --root apps/web test/units.test.ts test/TestDetail.test.tsx -t 'addresses|link that names|bookmark|refuses an answer|workflow and job' --maxWorkers=2
```

## Local checkpoint and production restrictions

I inspected the changed paths, text matches and eleven dashboard captures. The credential-shaped database URL in the API boundary test is a synthetic error fixture. Local environment files, credential files, logs, dependency caches and build outputs are excluded from the checkpoint.

**Production remains blocked.** All [HS-211 checklist restrictions](../operations/production-checklist.md) remain in force, including the prohibition on production purge and series reset pending independent verification of finding D. No production gate was closed by this review.
