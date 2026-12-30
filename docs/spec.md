# Heisenscope: product spec

**Status:** Draft v0.1 · 17 Dec 2026
**Owner:** RP
**Source of truth:** Heisenscope Final Project Brief (16 Dec 2026). If this file and the brief disagree, the brief wins until this file is updated on purpose.
**Related:** [ADR-001: Stack and free-tier limits](adr/001-stack.md) · [ADR-002: Ingestion and data model](adr/002-ingestion-and-data-model.md) · [ADR-003: Queue and worker](adr/003-queue-and-worker.md) · [ADR-006: Dashboard read access](adr/006-dashboard-read-access.md) · [ADR-007: Quarantine](adr/007-quarantine.md) · [ADR-008: Root-cause hypotheses](adr/008-root-cause-hypotheses.md)

**Approved amendment (HS-202, 21 Dec 2026):** The ingestion, retention, repository access, scoring evidence and failure-text handling decisions below supersede the corresponding wording in the brief. Other requirements retain their existing status.

**HS-203 correction (22 Dec 2026):** Ambiguous duplicate test identities in one JUnit report are rejected. Repeated independent executions use distinct uploads so that conflicting observations are preserved.

**HS-204-R1 correction:** Uploads require the test-step outcome; missing or unknown outcomes are rejected and contradictory, cancelled, infrastructure-error or otherwise incomplete reports remain partial. Each repository has a configurable 50 MiB default logical storage allocation within the global storage guard.

**HS-207 scoring amendment (23 Dec 2026)**

[ADR-005](adr/005-scoring.md) supersedes the brief on scoring, uncertainty and evaluation. Model v1 compares stable, broken and intermittent hypotheses. The series score is the posterior probability of intermittency given the selected passable-code counts. The failure-rate estimate and its 95% credible interval are conditional on the intermittent model. When unresolved failures affect the upper endpoint, the band spans two scenarios. Flips and passing-time variability are diagnostics only.

---

**HS-208-R1 amendment** — The worker uses [generation fencing and bounded per-test history](reviews/hs-208-r1-remediation.md). For every k from zero through the unresolved count U, attribute k failures to intermittency and the rest to commit breakage. Report the exact minimum and maximum as `scoreSensitivity`. This range has no probability coverage or calibrated confidence interpretation. The v1 central score and label thresholds remain fixed. Incomplete histories yield `unknown`.

**HS-209 amendment** — Scoring runs in a separate worker process fed by BullMQ. MongoDB holds all pending work and retry state, so losing Redis delays scoring but never loses it. See [ADR-003](adr/003-queue-and-worker.md).

**HS-209-R2 amendment** — Scores are read only through a shared service that withholds a label while evidence of the same comparison scope is waiting, obsolete or stale. An environment is current if it took part in the newest workflow run by run ID, so re-running an old run cannot bring a retired one back. See [ADR-005](adr/005-scoring.md#from-series-to-test).

**HS-210 amendment** — The dashboard reads through an API that needs a read token. An administrator issues it for one repository, and it cannot upload. Upload tokens cannot read. Guest mode (F9), the flip timeline, root causes and the quarantine list (F8) are not part of HS-210. See [ADR-006](adr/006-dashboard-read-access.md).

**HS-302 amendment (28 Dec 2026, proposed)** — Quarantine and root causes (F6, F7, the quarantine part of F8).

- Only an operator with a management token quarantines. A quarantine covers one test in one workflow and job on one branch, and works only while the test is currently flaky ([ADR-007](adr/007-quarantine.md)).
- **Step 2 of the user flow and the acceptance check of F7 change.** Quarantined tests stay in their job. An optional Action after the upload lets the job pass if every failed test is quarantined. The reasons are in [ADR-007](adr/007-quarantine.md#deviation-from-the-spec).
- Root causes are hypotheses. Fixed rules work without a language model. A model is asked only on an operator's request and with clearance for the repository ([ADR-008](adr/008-root-cause-hypotheses.md)). No model has been measured, so the target "beat the keyword-matching baseline" is open.
- Not built in HS-302: the flip timeline, guest mode (F9) and cached demo mode (F10).

**HS-303 amendment (28 Dec 2026, proposed)** — The flip timeline, F9 and F10.

- The timeline shows the stored executions of one environment, commit by commit. A flip counts only between executions of one commit that the score counts ([ADR-006](adr/006-dashboard-read-access.md#execution-history)).
- **F9 changes.** The demo at `?demo` replays answers that the real API gave about synthetic reports. It is part of the dashboard's files and needs no server, database or token, so it opens while the server sleeps. It is not live seeded data.
- **F10 changes.** The demo has no model output at all, because none has been measured or produced. It shows the fixed rules, labelled as an experimental fallback. Cached model answers can be added once a provider is cleared.

## 1. One-line pitch

Small teams running Jest or Vitest on GitHub Actions lose hours re-running red builds caused by flaky tests. Heisenscope tells them which tests look flaky, what evidence supports that assessment, and why each one is probably flaky, and it quarantines them so `main` stays green. Unlike existing tools, it publishes how accurate it is.

**Positioning statement (README and interviews):**
Heisenscope is an open-source flaky-test detector for Jest and Vitest on GitHub Actions that reports its own precision and recall, measured against assigned labels in held-out cohorts and against Node.js core's maintainer-labelled flaky-test history.

## 2. Problem

- A flaky test passes and fails on the same code. Each false red build costs a re-run, a context switch and some trust in CI.
- CircleCI's 2026 report: main-branch success at 70.8% across 28.7M workflows, against a 90% benchmark; recovery to green takes 72 minutes.
- Atlassian: flaky tests caused up to 21% of master build failures in the Jira frontend repo, wasting over 150,000 developer hours a year.
- Hashemi et al. (ICSME 2022): in JavaScript, concurrency and async waits are the main cause, then OS-specific and network issues.
- Existing tools (Trunk, BuildPulse, RWX Captain, several solo projects) already detect flaky tests. None found so far publishes detection precision and recall against a known ground truth. That measurement is the gap Heisenscope fills.

## 3. Personas

### Primary: Priya, maintainer of a small JavaScript project

| | |
|---|---|
| Who | Maintainer or lead on a team of 1-8 people. Public repo, Jest or Vitest, CI on GitHub Actions. |
| Pain | A red build on `main` usually means "re-run it and hope". She doesn't know which tests are flaky, how often, or why, so real failures get re-run too. |
| Current workaround | Manual re-runs, `retry` options in the test runner, or `.skip` on tests that annoy her, which hides real bugs. |
| What she needs | A ranked list of flaky tests with a confidence she can trust, a likely cause for each, and a way to stop them blocking `main` without deleting them. |
| What she won't do | Create an account, pay, or spend more than 10 minutes on setup. |
| Success for her | She adds five lines of YAML, and after a few days of normal CI runs she can name her flakiest tests and has quarantined them. |

### Secondary: Arjun, a technical reviewer (recruiter, interviewer, hiring engineer)

| | |
|---|---|
| Who | Spends 30-60 seconds on the README and live link, maybe 10 minutes if hooked. |
| Pain | Can't tell a real project from a generated clone. |
| What he needs | A live demo with no signup, a results table with numbers he can question, and a commit history that shows the work. |
| Success for him | Opens guest mode, sees scores and failure-rate bands, reads the results table and the "How I used AI" section, and has a specific question to ask in the interview. |

## 4. Core user flow (v1.0)

1. Priya configures compatible JUnit reporting, the API URL and an administrator-issued, repository-scoped, high-entropy, revocable token as a secret. The post-test upload can then be added in five lines of YAML when those prerequisites are in place.
2. Before tests, the step fetches the quarantine list. Quarantined tests run in a separate job that cannot fail the build.
3. After tests, the step uploads JUnit XML plus run metadata (immutable repository ID, SHA, run ID, attempt, upload key, branch and execution environment), retrying with backoff to survive a sleeping server.
4. After authentication, the API validates the upload and stores one run document with embedded results, unique on `(repoId, runId, runAttempt, uploadKey)`. It records a pending-scoring marker in the same insert. It then tries to queue a re-score job without waiting, and returns. The marker, not the queue, guarantees scoring ([ADR-003](adr/003-queue-and-worker.md)).
5. The worker recomputes each test's series scores, conditional failure rates and baseline from comparable executions. The displayed score is the highest current eligible score within one comparison scope, or null. Prior environments remain historical. Freshness and newest workflow-attempt rules in ADR-005 prevent obsolete classifications from determining current behavior. Determine the label separately using ADR-005 precedence. Only a flaky classification qualifies a test for quarantine. Tests above the tagging threshold remain eligible for root-cause tagging with failure evidence cleared for the intended provider.
6. The dashboard shows the test table (score, failure rate and band, flip timeline, root cause) and the quarantine toggle. Anyone can open it in guest mode with seeded data.

## 5. Functional requirements

| ID | Requirement | Acceptance check |
|---|---|---|
| F1 | Upload step for GitHub Actions in at most 5 lines of YAML when compatible JUnit reporting and API configuration already exist | Works in the flaky-zoo repo and one fresh public repo |
| F2 | `POST /ingest` validates metadata with Zod and parses bounded JUnit XML; reports with missing, ambiguous or duplicate test identities are rejected | Malformed upload returns 400 with a clear message; missing or duplicate identity returns actionable reporter configuration guidance; parser tests pass |
| F3 | Idempotent storage under the four-part upload key; distinct jobs, shards and repeated executions have distinct upload keys | Same upload sent twice is stored once and the score is unchanged; independent executions are preserved |
| F4 | Bayesian flakiness score and a separate failure rate with a 95% band per series, latest 100 eligible executions within 90 days | Scoring acceptance tests below pass |
| F5 | B1 flags a failure followed by a pass in one cell with matching test-file hashes. Missing proof is explicitly unverified. B2 records either order | Shown in every results table |
| F6 | LLM root-cause tagger with schema-validated output, cache, rate limit, provider fallback and evidence disclosure clearance | Invalid output retried once then stored as `unknown`; cached calls cost nothing; potentially sensitive or uncleared failure text stays inside the application |
| F7 | Quarantine list served to the Action | Quarantined tests run in a job that cannot fail the build |
| F8 | React dashboard: scores, failure rates and bands, flip timeline, quarantine list, "waking the server" state | Loading, empty, error and waking states all render |
| F9 | Guest mode with seeded data, no signup | Opens from the README link in a private window |
| F10 | Demo mode replays cached LLM output | Page still works with every LLM provider returning 429 |
| F11 | Evaluation harness writes `eval/results.md` | Re-running it reproduces the table |

### Scoring acceptance tests (write these first, by hand)

Compare outcomes only within one repository, test, SHA, branch, environment fingerprint, workflow file and reusable call site (legacy name in a separate scope), and normalized job. A flaky label requires at least two independent failures in cells with passes and a score of at least 0.95. Reproduced current breakage takes precedence.

| Situation | Expected behaviour |
|---|---|
| Fails 3 of 10 runs on one commit | Score above 0.8 |
| Never failed in 3 runs | Low score, wide failure-rate band, unknown |
| 1 failure in 3 runs vs 33 in 99 | Similar conditional failure-rate means, much wider band for 3 runs |
| Fails every run on a commit | With only failures, unknown until the broken threshold and minimum streak are met |
| One pass and one failure | Unknown with `SUSPECTED_FLAKY` |
| Same upload sent twice | Stored once; score unchanged |
| Failure only after the test file changed | Not counted as flakiness evidence |

## 6. Non-functional requirements

- **Cost:** runs at ₹0 with no credit card (see ADR-001).
- **Cold starts:** the hosted API sleeps when idle. The Action retries with backoff; the dashboard shows a "waking the server" state.
- **Data:** v1.0 supports public repositories only. Failure text remains untrusted and potentially sensitive even when the repository is public. External LLM calls require evidence cleared for disclosure, beyond best-effort redaction; repository visibility alone does not authorize disclosure (Gemini free tier may use prompts to improve Google products).
- **Database load and retention:** results embedded in run documents; TTL index on ordinary CI runs with 90-day retention; per-test statistics pre-aggregated (Atlas free tier is about 100 ops/s). Versioned reference evidence is preserved separately from ordinary CI retention. Seeded demo storage is bounded.
- **Reproducibility:** `docker compose up` runs the whole thing locally.
- **Observability:** errors go to Sentry.

## 7. Success metrics

Each metric is measured and reported with its sample size. No number goes into the README or a resume until it has been measured. "Target" means the bar v1.0 aims for, not a result.

### Product (does it work for Priya?)

| Metric | How measured | v1.0 target |
|---|---|---|
| Detection precision, recall, F1, PR-AUC after K = 3, 5, 10, 20 ordinary runs | Held-out cohorts vs independently assigned labels. Reserve seeds 3000000–3000399 until the evaluation freeze | Report paired differences vs B1 and B2 with 95% intervals for flagged and flagged-or-suspected. Target fewer false alarms than B1 under independently labelled infrastructure noise |
| Root-cause accuracy and macro-F1 | Hand-labelled Node.js test split (60-100 entries) and Hashemi classified commits, with a confusion matrix | Beat the keyword-matching baseline |
| Green main-branch rate before vs after quarantine | Zoo history | Reported next to CircleCI's 90% benchmark |
| Setup effort | Lines of YAML for the upload step with compatible JUnit reporting and API URL already configured | 5 or fewer |
| Ingest latency | k6 load test of `/ingest` | p95 reported at a stated request rate |
| LLM cost and latency | Tagger runs | Cost per 1,000 calls (expected ₹0) and p95 seconds reported |

Reference runs are regression inputs only. For injected failures, define true test intermittency and infrastructure faults independently before running detectors. Preserve the underlying test label for infrastructure noise and report results separately by cause.

### Evidence (does it convince Arjun?)

| Metric | How measured | v1.0 target |
|---|---|---|
| Labelling reliability | 20 Node.js entries re-labelled a week later, blind | Cohen's kappa reported, whatever it is |
| Live demo availability | Guest-mode link from the README | Opens with no signup |
| Commit history | Git log | Small daily commits whose messages explain why; no squashed "initial commit" |
| Outside users | People invited to add the Action | Invite 3-5, report honestly, never pad |

### Definition of done for v1.0 (Sat 9 Jan 2027)

- A live dashboard anyone can open in guest mode without signing up.
- A GitHub Action with a five-line upload step for public repos with compatible JUnit reporting and API URL configuration.
- A results table with confidence intervals for detection, root-cause accuracy and quarantine impact.
- A commit history where each day's work shows up as small commits explaining why.

## 8. Not doing (v1.0)

These are deliberate. Each one goes in the README's "not doing" list.

| Not doing | Why / what instead |
|---|---|
| User accounts | Repo-scoped tokens, one kind each for uploads, reading and managing; read-only guest demo for viewers |
| Private repository ingestion | Public repositories only in v1.0 |
| Payments or billing | Free, open-source project |
| WebSockets | Dashboard polls every few seconds |
| CI providers other than GitHub Actions | One integration done well |
| Languages other than JavaScript and TypeScript | Jest and Vitest JUnit XML only |
| Logistic-regression combiner | Cut for scope; Bayesian score plus baseline is a complete story |
| Running Node.js core's test suite | Too heavy; its `.status` history is mined instead |
| Kubernetes, multi-region, auto-scaling | Not needed at this scale; "what changes at 10x and 100x" goes in the README |
| Auto-retrying failed tests | Retries hide real bugs; quarantine with a tracked reason instead |
| Running on forked real-world repos | Moved to after v1.0 |
| Replacing Trunk | Heisenscope is a measured detector, not a competitor; Trunk is the comparison |

## 9. Open questions (from the Day-0 checklist)

- [ ] Does any existing tool publish flaky-detection precision and recall? If yes, measure against it.
- [x] Do Trunk's terms allow publishing a benchmark? **Yes (17 Dec 2026):** trunk.io/terms has no anti-benchmarking clause. Keep the head-to-head; don't scrape their site or copy their content.
- [ ] Does the Hashemi Zenodo package's licence allow redistribution? If not, link only. **Partly checked (17 Dec 2026):** Zenodo record 7111773, "An Empirical Study of Flaky Tests in JavaScript" (Massey University, ICSME 2022), version 2.0.0, published 27 Jun 2022. One file, `replicationPackage.zip` (43.4 kB): 735 flaky-test-related commits from the 40 most-starred JS projects, 481 of them classified by cause, plus the keyword list and the GitHub API mining script. It is commit metadata, not runnable tests, which fits the root-cause evaluation. **Licence not visible in the page copy I could read.** Until it is confirmed, link to the record and don't commit the zip or its CSVs to this repo. **Checked in HS-302:** the record says CC BY 4.0, the archive itself CC BY-SA 4.0. The rows stay out of this repository and only counts are published.
- [ ] Which Gemini models and limits does AI Studio show from India? (Record in ADR-001.) **Availability confirmed 17 Dec 2026**; model IDs and limits still to copy from AI Studio.
- [ ] Do my own mining-script counts land close to the brief's Node.js numbers?
