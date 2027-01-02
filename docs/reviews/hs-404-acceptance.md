# HS-404-UI: final acceptance review

**Date:** 31 December 2026. **Branch:** `hs-404-ui-redesign` on `8c763da`, working tree. Nothing committed, pushed or deployed.

## Verdict: conditional pass

The interface is ready for UI freeze. No critical issue was found, and the three major ones are fixed.

Two conditions apply before merging to `main`, which deploys:

1. **The three end-to-end dashboard tests must pass in CI.** They need MongoDB and were skipped here. This review changed three components they drive (`App`, `Branch`, `TestDetail`), so their earlier pass no longer covers the code.
2. **Check a preview deployment** at `/?demo` under the hosting provider's real security headers.

Live API integration has **not** been verified: no API was running.

## Findings

| # | Severity | Finding | Resolution |
|---|---|---|---|
| 1 | Major | Flakiness scores broke mid-number (`>0.99` / `9`) in every row at window widths of about 1024–1119 and 1330–1380 px ([capture](hs-404-acceptance/defect-split-scores-1024-before.png)) | Fixed: fixed-width score column, no mid-word breaks |
| 2 | Major | Label words broke mid-word ("Unkno/wn", "Historica/l") at about 768–820 and 1120 px | Fixed: fixed-width label column |
| 3 | Major | An environment that skipped a test in the newest run was described as "did not take part in the newest workflow run" | Fixed: the note now includes "had no eligible execution", under "Other environments" |
| 4 | Minor | A broken test showed "87.5%" failure rate beside "6 / 36", with the explanation only further down | Fixed: the table says "From the failing commits only" |
| 5 | Minor | The demo offered `Refresh`, which re-read the same recording | Fixed: hidden in the demo |
| 6 | Minor | The demo's "just now" and "4 h ago" were unexplained | Fixed: the demo notice says times are counted from the recording |
| 7 | Minor | On first load the demo moved focus into the content, so Tab skipped the skip link and navigation (also in v0.1.0) | Fixed: focus moves only after a view change |
| 8 | Minor | At 390 px the repository name was cut off | Fixed: the repository list is wider than the branch list |
| 9 | Minor | The production demo reported a `script-src eval` policy violation: zod probes `new Function` (same library call path as v0.1.0) | Fixed: zod's `jitless` setting, applied before any schema is built |

Finding 9 contradicts the "no policy violation" result in [the redesign review](hs-404-ui-redesign.md), whose captures ran on the development server without the policy.

### Left open

| Severity | Item |
|---|---|
| Minor | A hand-edited demo link to a test that does not exist says "the read token does not cover it" and offers `Try again` |
| Minor | The connect page and integration guide say "After publication, pin the reviewed full commit SHA". The `v0.1.0` tag is already on the remote. Also in v0.1.0; the wording is the owner's call |
| Minor | At 768 px the quarantine table wraps a test name to three lines |
| By design | There is no sorting control or search by test name. The API offers a fixed order and two filters |

## Accuracy

| Check | Result |
|---|---|
| Score, sensitivity bounds, breakage probability, failure rate, interval, label and reason of all 46 recorded environments, recomputed from [ADR-005](../adr/005-scoring.md) without the project's code | No mismatch |
| Evidence counts against the raw execution histories, and overview totals against rows | No mismatch |
| Drawn position of 44 rate bands and 44 score points, against the data | All within 1.6 px |
| 1,418 execution marks (outcome, rail, counted or not) and 20 flips, against the histories and the model's flip count | No mismatch |
| Demo marking | "Synthetic data" tag and notice on every demo page |

## Tested

**Pages:** connect (with setup steps), overview of both branches, label and evidence filters, empty filter, tests that are flaky, suspected, broken, stable, without evidence, incomplete and historical, a missing test and a missing workflow/job.

**States, against a stand-in API inside the browser:** loading, slow server, outage, failed refresh, pending, no branches, 31 branches with long names and a truncated list, paging, operator unlock, short reason, refused decision. The unreachable-API message on the connect page was a real refused connection.

**Widths:** 1440, 1024, 768 and 390 px for every demo page (64 captures). Split words were also checked at 25 widths from 320 to 1600 px.

**Interactions:** filtering, total cards, browser back and forward, row click, environment switch, history table, pointer readout, branch switch, leaving and re-entering the demo, skip link, visible focus on 30 Tab stops, arrow keys and Enter, token validation, copy button.

## Verification

Windows 11, Node 24.12.0, Edge (Chromium), headless.

| Check | Result |
|---|---|
| `eslint . --max-warnings 0` | Clean |
| Type check, all workspaces | Clean |
| Web tests, `--maxWorkers=3` | 130 passed, 3 skipped (end-to-end, need MongoDB) |
| Production build of the web app | Succeeds. JS 121.29 kB and CSS 8.24 kB gzip for the main files |
| axe (WCAG 2.0–2.2 A and AA, best practice) on the captures | No violation |
| Console errors, off-site requests, sideways scrolling | None |
| Production demo under `default-src 'self'; connect-src 'none'`, all 27 test pages | Only the site's own files, no fetch or XHR, nothing stored, no policy violation |

While lint, type check and build ran beside the tests, one paging test exceeded its 5-second limit. Run without them, the suite passed.

Four tests were added, and all four failed before the fixes. Finding 9 has no unit test; the policy check above covers it. The layout fixes were checked in the browser, since jsdom does no layout.

## Files changed by this review

| File | Reason |
|---|---|
| `apps/web/src/styles/overview.css` | Findings 1, 2 |
| `apps/web/src/TestDetail.tsx` | Findings 3, 4, 5 |
| `apps/web/src/styles/detail.css` | Finding 4 |
| `apps/web/src/Branch.tsx` | Finding 5 |
| `apps/web/src/App.tsx` | Findings 5, 6, 7 |
| `apps/web/src/styles/shell.css` | Finding 8 |
| `apps/web/src/validation-config.ts` (new), `apps/web/src/main.tsx` | Finding 9 |
| `apps/web/test/redesign.test.tsx` | Tests for findings 3–7 |
| `docs/screenshots/overview.png`, `test-detail.png` | Recaptured for the changed interface |
| This report and `hs-404-acceptance/` | Deliverables |

The backend, shared packages, Actions, package manifests and lockfile are unchanged.

## Screenshots

| View | Desktop | Smaller |
|---|---|---|
| Connect | [1440](hs-404-acceptance/connect-1440.png) | [390](hs-404-acceptance/connect-390.png) |
| Overview | [1440](hs-404-acceptance/overview-1440.png), [1024](hs-404-acceptance/overview-1024.png) | [768](hs-404-acceptance/overview-768.png), [390](hs-404-acceptance/overview-390.png) |
| Flaky test | [1440](hs-404-acceptance/test-flaky-1440.png) | [390](hs-404-acceptance/test-flaky-390.png) |
| Broken test | [1440](hs-404-acceptance/test-broken-1440.png) | |
| Operator controls (stand-in API) | [1440](hs-404-acceptance/state-operator-1440.png) | |
| Pending upload (stand-in API) | | [390](hs-404-acceptance/state-pending-390.png) |

## Limitations and integration blockers

- **No live API, worker, MongoDB or Redis was exercised.** This computer has no MongoDB or Redis from a trusted installation.
- Only Chromium was tried. No Firefox, Safari, real phone or screen reader.
- The security policy used here is the one described in the redesign review and the asset test. The hosting configuration is not in the repository.
- `apps/web/dist` now holds a build made with a placeholder API address. Do not deploy that folder.
