# Heisenscope

Flaky-test detection for Jest and Vitest suites in GitHub Actions. Heisenscope collects JUnit reports from your CI runs, scores every test with a Bayesian model, shows the evidence behind each label, and lets a named person quarantine a flaky test without hiding its failures.

**Status:** built and tested locally. It has **not been deployed**, and its GitHub Actions have not yet run on GitHub. See [known limitations](#known-limitations).

![Overview of a branch in the demo](docs/screenshots/overview.png)

## The problem

A flaky test passes and fails on the same code. It blocks merges, teaches a team to press "re-run", and hides real failures among the noise. Two easy answers go wrong:

- **Re-run until green** treats a genuine, intermittent bug like noise.
- **"It failed and then passed, so it is flaky"** also accuses healthy tests that failed once because a runner or a network did.

Heisenscope asks for more: how much do the recorded runs actually support "this test is intermittent", compared with "it is stable" and "it is broken"? When they do not settle it, the answer is `unknown`.

## Try the demo

No account, database or server is needed. The data is synthetic: invented reports, scored by the real model and recorded.

```bash
npm ci
npm run dev -w @heisenscope/web
```

Open <http://127.0.0.1:5173/?demo>.

| A flaky, quarantined test | Its executions, commit by commit |
|---|---|
| ![Test detail with score, quarantine and environments](docs/screenshots/test-detail.png) | ![Timeline of passes and failures by commit](docs/screenshots/timeline.png) |

## Architecture

```mermaid
flowchart LR
  subgraph CI[GitHub Actions job]
    T[Jest or Vitest] --> U[upload Action]
    U --> G[quarantine Action, optional]
  end
  U -- "JUnit + run metadata" --> API[API: Express]
  G -- "read token" --> API
  API --> DB[(MongoDB)]
  API -- "new upload" --> Q[(Redis / BullMQ)]
  Q --> W[Scoring worker]
  W --> DB
  D[Dashboard: React] -- "read and management tokens" --> API
  API -. "only when an operator asks, for a cleared repository" .-> L[Language model]
```

| Path | Content |
|---|---|
| [apps/api](apps/api) | Ingestion, scoring worker, dashboard, quarantine and diagnosis endpoints, admin commands |
| [apps/web](apps/web) | Dashboard |
| [packages/shared](packages/shared) | JUnit parser, scoring model and contracts, used by both sides |
| [actions/upload](actions/upload), [actions/quarantine](actions/quarantine) | GitHub Actions |
| [eval](eval) | Benchmark, baselines and their results |
| [docs](docs) | Specification, decision records, operations |

Redis only wakes the worker. MongoDB holds the reports and scores, so an upload made while Redis is down is scored later.

## GitHub Actions integration

An administrator registers your public repository and gives you an upload token. If your job already writes a repository-relative `junit.xml`, has `HEISENSCOPE_API_URL` set and gives the test step the ID `tests`, the upload is five lines:

```yaml
- uses: tushar-cr7/heisenscope/actions/upload@v0.1.0
  if: ${{ !cancelled() && steps.tests.outcome != 'skipped' }}
  with:
    token: ${{ secrets.HEISENSCOPE_UPLOAD_TOKEN }}
    test-outcome: ${{ steps.tests.outcome }}
```

The examples use the release tag. For CI, pin its reviewed full commit SHA after publication. A failing test still fails the job. Reporter setup, Vitest, monorepos, matrices and the quarantine gate are in the [integration guide](docs/integrations/github-actions.md).

## Local setup

**With Docker Compose**, which brings MongoDB and Redis:

```bash
docker compose up --build
```

The dashboard is at <http://127.0.0.1:5173> and the API at <http://127.0.0.1:3000>, both open to this computer only. See [compose.yaml](compose.yaml); it is for development, not for a server. To register a repository, run the admin command inside the `api` service:

```bash
docker compose exec api npm run admin:repo -w @heisenscope/api -- create --repository owner/name --repository-id <numeric-id>
```

**Without Docker** you need Node 24 and npm 11.

**Dashboard with a real API and synthetic reports** (also needs MongoDB 8 on this computer, no Redis):

```bash
npm ci
export MONGODB_TEST_URI=mongodb://127.0.0.1:27017   # PowerShell: $env:MONGODB_TEST_URI = "..."
npm run demo:dashboard -w @heisenscope/api          # prints read and management tokens
npm run dev -w @heisenscope/web                     # in a second terminal
```

See [running the dashboard](docs/operations/dashboard.md) for the commands that add and score new reports.

**Full system** (MongoDB and Redis, for example `docker compose up -d mongo redis`): copy [apps/api/.env.example](apps/api/.env.example) to `apps/api/.env`, set `MONGODB_URI` and `REDIS_URL`, then:

```bash
npm run dev                                   # API on :3000, dashboard on :5173
npm run dev:worker -w @heisenscope/api        # second terminal
```

Repositories and tokens are managed with `npm run admin:repo -w @heisenscope/api`. It reads `MONGODB_URI` from the shell, not from `.env`.

**Checks:**

```bash
npm run lint && npm run typecheck && npm test && npm run build
```

Tests that need a database or Redis are skipped unless `MONGODB_TEST_URI` or `REDIS_TEST_URL` is set. A production build of the dashboard needs `VITE_API_URL` with an HTTPS address.

## How the score works

Each test is scored separately for every branch, workflow, job and environment. Only a pass and a failure **on the same commit in the same series** count as evidence of flakiness.

Three explanations of the counts compete, with `F` failures and `S` passes on commits where the test can pass:

| Explanation | Likelihood | Prior |
|---|---|---|
| Stable: fails only for outside reasons | ε^F · (1−ε)^S | 0.90 |
| Broken: passes only for outside reasons | (1−ε)^F · ε^S | 0.05 |
| Intermittent: unknown failure rate θ, uniform prior | ∫ θ^F (1−θ)^S dθ = B(F+1, S+1) | 0.05 |

The **flakiness score** is the posterior probability of "intermittent", with ε = 0.001. A test is labelled `flaky` at a score of 0.95 or more, with at least two such failures and one pass; a single one is shown as "suspected", and a test that now keeps failing is `broken` instead. The **failure rate** and its 95% interval are reported separately, because a test can fail rarely and still certainly be flaky. The window is the newest 100 executions, at most 90 days old.

The parameters were fixed before any benchmark outcome was seen. The full rules, including how `broken` and `stable` are decided, are in [ADR-005](docs/adr/005-scoring.md). The score is a model's probability, not a measured chance that the label is right.

## Measured results

Model v1 against two rules anyone could write: **B1**, "a failure, then a pass on the same commit", and **B2**, "both outcomes on the same commit". The protocol was frozen before the held-out runs. 40 synthetic Jest tests (12 flaky) in 20 cohorts; intervals and all tables are in [eval/results.md](eval/results.md).

### Clean data: the simple rules find more

| 10 runs per test | Precision | Recall | False-positive rate |
|---|---:|---:|---:|
| Heisenscope `flaky` | 100% | 90.4% | 0.0% |
| B1 | 100% | 97.9% | 0.0% |
| B2 | 100% | 98.8% | 0.0% |

No rule can raise a false alarm here, because stable tests in the benchmark never fail. The exact 95% limit on that 0% is 12.3%. The model asks for a second contradiction, which costs recall: 7.5 points against B1 [2.1, 14.2].

![Recall by detector and number of runs](eval/charts/recall-clean.svg)

### With noise: fewer false alarms

Here 1% of passing results were turned into failures that nothing marks as infrastructure.

| | Precision | Recall | False-positive rate |
|---|---:|---:|---:|
| 10 runs, Heisenscope | 99.1% | 91.1% | 0.3% |
| 10 runs, B1 | 85.0% | 98.1% | 7.4% |
| 20 runs, Heisenscope | 99.8% | 97.6% | 0.1% |
| 20 runs, B1 | 74.4% | 100% | 14.7% |

The 1% rate was chosen, not measured in real CI. At 0.1% noise the gap in precision after 10 runs is 1.8 points.

### Rare flakes are hard

In a simulation, after 20 runs the model finds 8% of tests that fail 5% of the time, and B1 finds 52%. After 100 runs the figures are 74% and 98%.

## Real-world validation and its limits

On 63 open-source Jest projects with 20 runs per test (the published JS-TOD dataset), the model flagged tests in 7 projects, and the dataset's authors report order-dependent tests in all 7. They report two more, which no detector found. B1 also flagged 3 further projects. [Details](eval/realworld/results.md).

This is **agreement** with other people's findings from the same runs, per project. It is not accuracy, and nothing is known per test. The history of Node.js core could not be scored, because its public record has [no passes](eval/realworld/nodejs-history.md). No production use has been measured.

## Root causes

For a flaky test, Heisenscope shows redacted excerpts of the failure messages and, on request, a hypothesis. A language model is an **optional, experimental** addition (Gemini, Groq or OpenRouter). None is configured by default, and nothing is sent unless an administrator has cleared the repository and an operator clicks.

- **No language model has been measured.** Its accuracy, latency and cost are unknown. The [study](eval/rootcause/llm-protocol.md) is prepared and not run.
- The fixed rules are an **experimental fallback**. On 12 synthetic flaky tests' failure messages the frozen rules named the cause correctly in 2, fewer than always guessing the most common cause (3). After a parser fix they answer once and abstain otherwise. [Results](eval/rootcause/results.md).

Hypotheses never change a label, a score or a quarantine.

## Quarantine safety

- Only a named operator, holding a management token, can quarantine or release. Neither the score nor a model can.
- A quarantine covers one test in one workflow and job on one branch, and records who, why and on what evidence.
- Quarantined tests keep running and are recorded and scored as before.
- It takes effect only in workflows that add the gate Action, after the tests have run.
- The gate lets a job pass only if **every** failed test is quarantined **and** currently flaky. A stale or missing score, an incomplete report, an unreachable API or any other doubt leaves the failure in place.

Do not put `continue-on-error` on a test step without the gate after it. More in [ADR-007](docs/adr/007-quarantine.md).

## Deployment

The planned setup is Railway (API, worker, Redis), Vercel (dashboard) and MongoDB Atlas. Follow [the deployment guide](docs/operations/deployment.md), and only after every gate in the [production checklist](docs/operations/production-checklist.md). The checks for the combined release are in the [release verification plan](docs/operations/release-verification.md).

**Production is currently blocked**: nothing has been verified on a hosted system.

## Known limitations

- Not deployed. The upload and quarantine Actions have only run against simulated GitHub environments.
- The release-candidate workflow checks live Redis recovery on the exact release commit.
- Purging a repository's data is disabled against a remote database, pending review.
- Public GitHub repositories, Jest and Vitest, JUnit XML. No other CI system.
- No user accounts. Access is by per-repository tokens, issued by an administrator.
- The model is conservative: on clean data it finds fewer flaky tests than the simple rules, and it cannot say `stable` before 35 passes.
- Renaming a test or moving a workflow file starts a new history.
- The run-by-run view shows the newest 100 executions of one environment.
- Docker Compose is for local development. The release-candidate workflow checks startup and readiness.

## Development Approach

Heisenscope was developed using an AI-assisted engineering workflow with Claude Code and OpenAI Codex. I managed the product scope, architectural decisions, implementation priorities and release acceptance criteria. Independent reviews, automated tests and reproducible benchmarks were used to verify AI-generated implementations and identify correctness issues.

## License

[MIT](LICENSE) for the original code. Bundled libraries and datasets keep their own licenses: see the [third-party notices](THIRD_PARTY_NOTICES.md).
