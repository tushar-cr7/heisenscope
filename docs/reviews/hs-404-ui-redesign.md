# HS-404-UI: dashboard redesign

**Date:** 30 December 2026. **Branch:** `hs-404-ui-redesign`, from `8c763da` (v0.1.0). **Status:** implemented and verified locally. Not committed, pushed or deployed.

Only the dashboard changed. The backend, database, scoring model, evaluation results, Action contracts, recorded demo data and `package-lock.json` are untouched, and so are the data-fetching, credential and address code: `api-client.ts`, `use-resource.ts`, `resources.ts`, `route.ts`, `wording.ts`, `Controls.tsx` and `demo/`.

## Design decisions

The dashboard reads as a measuring instrument. Four rules carry the design.

| Rule | Why |
|---|---|
| **Solid means a current decision. Hatching means no authority**: a withheld label, a past result, a scenario or synthetic data | The difference that matters most in this product can be seen before a word is read |
| **Score and failure rate never look alike.** The score is an indigo point on a ruler. The rate is a cyan band around a line | They are different quantities on scales of the same length. The band holds 95% probability. The score's bounds are open brackets, because they are scenarios and hold none |
| **Red, amber and green belong to labels and outcomes.** Indigo is for interaction and the score | Colour keeps one meaning. Every status also has its own shape and word |
| **A line joins runs of one commit only** | A change between commits is not a flip, so the drawing cannot suggest one |

The mark is an H whose bar is a flip. Surfaces are graphite, type is IBM Plex Sans and Mono. The fonts are files of the site, because the demo's security policy blocks any other origin.

## What changed

| Experience | Now |
|---|---|
| Connection, onboarding | Form and demo entry side by side, a drawing of what a flip is, numbered steps with copy buttons |
| Repository and branch | A side rail lists branches with their last upload, with search from 11 branches up. Below 1,120 px, native lists replace it |
| Overview | All standings as one bar, then the same numbers in the same order. Pointing at a number shows its part. Shows how many standings are eligible for quarantine, which the API already sent |
| Test explorer | Denser rows with a score gauge and observed counts. The whole row opens the test, with one stop for Tab. Cards on a phone |
| Investigation | Verdict, environments, runs, estimates, then hypotheses. Quarantine stays in view beside them on wide screens |
| Timeline | Passed runs on one rail, failed ones on another, flips in amber. Long commits wrap |
| Environments | One shared scale. Past results are hatched and grey |
| Quarantine | State, effect, control and a dated history |
| Hypotheses | A dashed frame, because nothing in it is established |
| Loading, empty, pending, error | One pattern, always with the page's heading |
| Demo | Notice at the top of every page, and a "Synthetic data" tag that stays in view on wide screens |

The list shows counted failures and passes, not a failure rate: the list endpoint does not send one.

## Screenshots

Before and after with the same data and window. All captures: [before](hs-404/before), [after](hs-404/after).

| View | Before | After |
|---|---|---|
| Connect | [desktop](hs-404/before/01-connect-desktop.png), [phone](hs-404/before/01-connect-mobile.png) | [desktop](hs-404/after/01-connect-desktop.png), [phone](hs-404/after/01-connect-mobile.png) |
| Onboarding | [desktop](hs-404/before/02-onboarding-desktop.png) | [desktop](hs-404/after/02-onboarding-desktop.png) |
| Overview | [desktop](hs-404/before/03-overview-desktop.png), [tablet](hs-404/before/03-overview-tablet.png), [phone](hs-404/before/03-overview-mobile.png) | [desktop](hs-404/after/03-overview-desktop.png), [tablet](hs-404/after/03-overview-tablet.png), [phone](hs-404/after/03-overview-mobile.png) |
| Filtered list | [desktop](hs-404/before/04-filtered-desktop.png) | [desktop](hs-404/after/04-filtered-desktop.png) |
| Flaky, quarantined | [desktop](hs-404/before/05-flaky-detail-desktop.png), [tablet](hs-404/before/05-flaky-detail-tablet.png), [phone](hs-404/before/05-flaky-detail-mobile.png) | [desktop](hs-404/after/05-flaky-detail-desktop.png), [tablet](hs-404/after/05-flaky-detail-tablet.png), [phone](hs-404/after/05-flaky-detail-mobile.png) |
| Broken | [desktop](hs-404/before/06-broken-detail-desktop.png) | [desktop](hs-404/after/06-broken-detail-desktop.png) |
| Historical | [desktop](hs-404/before/07-historical-detail-desktop.png) | [desktop](hs-404/after/07-historical-detail-desktop.png) |
| Nothing matches | [desktop](hs-404/before/09-empty-filter-desktop.png) | [desktop](hs-404/after/09-empty-filter-desktop.png) |
| Pending overview | [desktop](hs-404/before/10-pending-overview-desktop.png) | [desktop](hs-404/after/10-pending-overview-desktop.png) |
| Pending test | [desktop](hs-404/before/11-pending-detail-desktop.png), [phone](hs-404/before/11-pending-detail-mobile.png) | [desktop](hs-404/after/11-pending-detail-desktop.png), [phone](hs-404/after/11-pending-detail-mobile.png) |
| Loading | [desktop](hs-404/before/12-loading-desktop.png) | [desktop](hs-404/after/12-loading-desktop.png) |
| Outage | [desktop](hs-404/before/13-outage-desktop.png) | [desktop](hs-404/after/13-outage-desktop.png) |
| Could not refresh | [desktop](hs-404/before/14-unconfirmed-desktop.png) | [desktop](hs-404/after/14-unconfirmed-desktop.png) |
| Operator controls | [desktop](hs-404/before/15-operator-desktop.png), [phone](hs-404/before/15-operator-mobile.png) | [desktop](hs-404/after/15-operator-desktop.png), [phone](hs-404/after/15-operator-mobile.png) |
| Job not available | [desktop](hs-404/before/16-scope-unavailable-desktop.png) | [desktop](hs-404/after/16-scope-unavailable-desktop.png) |
| Branch by name | [desktop](hs-404/before/17-many-branches-desktop.png), [phone](hs-404/before/17-many-branches-mobile.png) | [desktop](hs-404/after/17-many-branches-desktop.png), [phone](hs-404/after/17-many-branches-mobile.png) |

Every value comes from the recorded synthetic demo. Pending, outage, operator and long-list states were produced by a stand-in for the API that alters those answers.

## Verification

Windows 11, Node 24.12.0, Chromium headless.

| Check | Result |
|---|---|
| Existing dashboard tests, none edited | 112 pass |
| New tests | 14 pass: branch search, score and rate drawings, flips, copying, headings, no `data:` or foreign address |
| End-to-end dashboard tests | 3 pass, against the real API and a throwaway MongoDB 8.0.4: ingestion to label, switching repositories, quarantine and release |
| Shared, upload Action and API tests | 285, 128 and 255 pass. 408 API tests need MongoDB or Redis and were skipped. No code of theirs changed |
| Lint, type check, production build | Clean |
| 37 captures: 17 states on desktop and phone, 3 on tablet | No console error, policy violation or sideways scrolling |
| axe, WCAG 2.2 A and AA plus best practice, on all 37 | No violation. v0.1.0 had 26 captures with one or more |
| Widths from 320 to 2,560 px, and 230-character names | No sideways scrolling |
| Keyboard | Focus visible at each of the first 26 stops, arrow keys and Enter open a test, focus moves to the content |
| Demo isolation, under the live demo's policy | All 27 test pages opened: 7 requests, all for the site's own files, none by script |

## Known limitations

- Browsers other than Chromium, real phones and screen readers were not tried.
- The build adds 79 KB of fonts. JavaScript grows by 2 KB and CSS by 4 KB (gzip).
- The fonts cover Latin text. Other scripts use the system font.
- Red and amber fills are close for people with deuteranopia (ΔE 7.2, target 8). Gaps, order, glyphs and labels tell them apart.
- The timeline's readout needs a pointer or touch. "Show as a table" gives the same facts to the keyboard.
- There is still no search by test name or sorting by column. The API offers neither, and doing it on one page would look as if it covered the branch.

## Handoff to Codex

1. Review the working tree on `hs-404-ui-redesign`. Nothing is staged. `v0.1.0` still names `8c763da`.
2. Run what CI runs: `npm ci`, `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` with `VITE_API_URL` set to an HTTPS address. CI must run the tests that need MongoDB and Redis.
3. Commit with the owner's identity and no co-author or AI attribution. Suggested message: `feat(web): redesign the dashboard`.
4. **Merging to `main` deploys** ([deployment guide](../operations/deployment.md)). Try the build as a preview first.
5. Keep the demo's security policy header as it is: the build needs no exception. After deploying, open `/?demo` and check that the text is in IBM Plex and that the console is empty.
6. The connect page still names `actions/upload@v0.1.0`. This change needs no new Action release.
