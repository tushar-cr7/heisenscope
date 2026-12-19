# Heisenscope: product spec

**Status:** Draft v0.1 · 17 Dec 2026
**Owner:** RP
**Source of truth:** Heisenscope Final Project Brief (16 Dec 2026). If this file and the brief disagree, the brief wins until this file is updated on purpose.
**Related:** [ADR-001: Stack and free-tier limits](adr/001-stack.md)

---

## 1. One-line pitch

Small teams running Jest or Vitest on GitHub Actions lose hours re-running red builds caused by flaky tests. Heisenscope tells them which tests are flaky, how sure it is, and why each one is probably flaky, and it quarantines them so `main` stays green. Unlike existing tools, it publishes how accurate it is.

**Positioning statement (README and interviews):**
Heisenscope is an open-source flaky-test detector for Jest and Vitest on GitHub Actions that reports its own precision and recall, measured against a 50-run ground truth and against Node.js core's maintainer-labelled flaky-test history.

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
| Who | Maintainer or lead on a team of 1-8 people. Public or small repo, Jest or Vitest, CI on GitHub Actions. |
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
| Success for him | Opens guest mode, sees scores with uncertainty bands, reads the results table and the "How I used AI" section, and has a specific question to ask in the interview. |

## 4. Core user flow (v1.0)

1. Priya adds the `heisenscope/upload` step to her workflow (5 lines of YAML) and a repo-scoped token as a secret.
2. Before tests, the step fetches the quarantine list. Quarantined tests run in a separate job that cannot fail the build.
3. After tests, the step uploads JUnit XML plus run metadata (repo, SHA, run id, attempt, branch), retrying with backoff to survive a sleeping server.
4. The API validates the upload, stores it once (unique on `runId + attempt`), enqueues a re-score job and returns quickly.
5. The worker recomputes each test's Bayesian flakiness score and uncertainty band, and the baseline rule alongside it. Tests above the threshold are sent to the LLM tagger for a root-cause category, evidence lines and a suggested fix.
6. The dashboard shows the test table (score, band, flip timeline, root cause) and the quarantine toggle. Anyone can open it in guest mode with seeded data.

## 5. Functional requirements

| ID | Requirement | Acceptance check |
|---|---|---|
| F1 | Upload step for GitHub Actions in at most 5 lines of YAML | Works in the flaky-zoo repo and one fresh public repo |
| F2 | `POST /ingest` validates JUnit XML + metadata with Zod | Malformed upload returns 400 with a clear message; parser tests pass |
| F3 | Idempotent storage | Same upload sent twice is stored once and the score is unchanged |
| F4 | Bayesian flakiness score with uncertainty band, per test, over a moving window | Section 7 acceptance tests pass (see below) |
| F5 | Baseline rule computed alongside: "failed, then passed on re-run without the file changing" | Shown in every results table |
| F6 | LLM root-cause tagger with schema-validated output, cache, rate limit and provider fallback | Invalid output retried once then stored as `unknown`; cached calls cost nothing |
| F7 | Quarantine list served to the Action | Quarantined tests run in a job that cannot fail the build |
| F8 | React dashboard: scores, bands, flip timeline, quarantine list, "waking the server" state | Loading, empty, error and waking states all render |
| F9 | Guest mode with seeded data, no signup | Opens from the README link in a private window |
| F10 | Demo mode replays cached LLM output | Page still works with every LLM provider returning 429 |
| F11 | Evaluation harness writes `eval/results.md` | Re-running it reproduces the table |

### Scoring acceptance tests (write these first, by hand)

| Situation | Expected behaviour |
|---|---|
| Fails 3 of 10 runs on one commit | Score above 0.8 |
| Never failed in 3 runs | Low score with a wide band |
| 1 flip in 3 runs vs 10 flips in 100 runs | Similar centre, much wider band for 3 runs |
| Fails every run on a commit | Not flagged flaky (broken, not flaky) |
| Same upload sent twice | Stored once; score unchanged |
| Failure only after the test file changed | Not counted as flakiness evidence |

## 6. Non-functional requirements

- **Cost:** runs at ₹0 with no credit card (see ADR-001).
- **Cold starts:** the hosted API sleeps when idle. The Action retries with backoff; the dashboard shows a "waking the server" state.
- **Data:** only public or synthetic test data goes to the LLM (Gemini free tier may use prompts to improve Google products).
- **Database load:** executions written in batches; TTL index on old executions; per-test statistics pre-aggregated (Atlas free tier is about 100 ops/s).
- **Reproducibility:** `docker compose up` runs the whole thing locally.
- **Observability:** errors go to Sentry.

## 7. Success metrics

Each metric is measured and reported with its sample size. No number goes into the README or a resume until it has been measured. "Target" means the bar v1.0 aims for, not a result.

### Product (does it work for Priya?)

| Metric | How measured | v1.0 target |
|---|---|---|
| Detection precision, recall, F1, PR-AUC after K = 3, 5, 10, 20 ordinary runs | Zoo history vs the 50-run ground truth, bootstrap 95% CIs | Beat the baseline rule on F1 at K = 10, with CIs reported |
| Root-cause accuracy and macro-F1 | Hand-labelled Node.js test split (60-100 entries) and Hashemi classified commits, with a confusion matrix | Beat the keyword-matching baseline |
| Green main-branch rate before vs after quarantine | Zoo history | Reported next to CircleCI's 90% benchmark |
| Setup effort | Lines of YAML to add the Action | 5 or fewer |
| Ingest latency | k6 load test of `/ingest` | p95 reported at a stated request rate |
| LLM cost and latency | Tagger runs | Cost per 1,000 calls (expected ₹0) and p95 seconds reported |

### Evidence (does it convince Arjun?)

| Metric | How measured | v1.0 target |
|---|---|---|
| Labelling reliability | 20 Node.js entries re-labelled a week later, blind | Cohen's kappa reported, whatever it is |
| Live demo availability | Guest-mode link from the README | Opens with no signup |
| Commit history | Git log | Small daily commits whose messages explain why; no squashed "initial commit" |
| Outside users | People invited to add the Action | Invite 3-5, report honestly, never pad |

### Definition of done for v1.0 (Sat 9 Jan 2027)

- A live dashboard anyone can open in guest mode without signing up.
- A GitHub Action any public repo can add in five lines of YAML.
- A results table with confidence intervals for detection, root-cause accuracy and quarantine impact.
- A commit history where each day's work shows up as small commits explaining why.

## 8. Not doing (v1.0)

These are deliberate. Each one goes in the README's "not doing" list.

| Not doing | Why / what instead |
|---|---|
| User accounts | Repo-scoped token for uploads; read-only guest demo for viewers |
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
- [ ] Does the Hashemi Zenodo package's licence allow redistribution? If not, link only. **Partly checked (17 Dec 2026):** Zenodo record 7111773, "An Empirical Study of Flaky Tests in JavaScript" (Massey University, ICSME 2022), version 2.0.0, published 27 Jun 2022. One file, `replicationPackage.zip` (43.4 kB): 735 flaky-test-related commits from the 40 most-starred JS projects, 481 of them classified by cause, plus the keyword list and the GitHub API mining script. It is commit metadata, not runnable tests, which fits the root-cause evaluation. **Licence not visible in the page copy I could read.** Until it is confirmed, link to the record and don't commit the zip or its CSVs to this repo.
- [ ] Which Gemini models and limits does AI Studio show from India? (Record in ADR-001.) **Availability confirmed 17 Dec 2026**; model IDs and limits still to copy from AI Studio.
- [ ] Do my own mining-script counts land close to the brief's Node.js numbers?
