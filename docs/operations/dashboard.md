# Running the dashboard

Design and API reference: [ADR-006](../adr/006-dashboard-read-access.md), for quarantine [ADR-007](../adr/007-quarantine.md), for root causes [ADR-008](../adr/008-root-cause-hypotheses.md).

## Try it with synthetic data

You need Node 24 and a MongoDB 8 on this computer. No Redis is needed.

```bash
npm ci

# Terminal 1. PowerShell: $env:MONGODB_TEST_URI = "mongodb://127.0.0.1:27017"
export MONGODB_TEST_URI=mongodb://127.0.0.1:27017
npm run demo:dashboard -w @heisenscope/api

# Terminal 2
npm run dev -w @heisenscope/web
```

Open <http://127.0.0.1:5173> and enter one of the read tokens that terminal 1 prints. To quarantine a test, open it, choose **Unlock controls** and enter the management token of the same repository. Then type commands in terminal 1 and watch the page follow within 15 seconds, or press **Refresh**:

| Command | Effect |
|---|---|
| `report` | Ingests a newer report from a new environment. Affected tests become **Pending** and lose their label |
| `score` | Scores what is waiting. After `report`, those tests are **Unknown**: one pass in a new environment proves little |
| `passing` | Ingests the next run of the usual two environments. After `score`, the earlier labels return and the broken test is stable |
| `quit` | Stops and deletes the data |

Each start uses a new database and drops it at the end. Only a MongoDB on this computer is accepted, and `.env` is not read.

**What this shows and what it does not.** Reports go through the real `POST /ingest` and the real scoring processor. The queue is a stand-in inside the same process, so this says nothing about Redis, BullMQ or the worker process. The "language model" is a stand-in too: it always gives the same labelled text and sends nothing.

## Demo without a server

`npm run dev -w @heisenscope/web`, then <http://127.0.0.1:5173/?demo>. The data is recorded and synthetic, and nothing can be changed. A hosted dashboard has the same address. To record it again, set `MONGODB_TEST_URI` as above and run `npm run demo:record -w @heisenscope/api`.

## Use your own data

`npm run dev` reads `apps/api/.env`. Check which database it names before you start it.

1. Set `MONGODB_URI` in `apps/api/.env`.
2. Issue a read token. The command prints it once and checks on GitHub that the repository is public:

   ```bash
   npm run admin:repo -w @heisenscope/api -- add-read-token --repository-id 123
   ```

3. Run `npm run dev`. Scores need the worker, which needs Redis ([how](scoring-worker.md)).

To withdraw a token, use the token ID that was printed with it. Open dashboards lose access at their next request.

```bash
npm run admin:repo -w @heisenscope/api -- revoke-read-token --repository-id 123 --token-id <uuid>
```

## Operators

Issue one management token per person, so that the history names the right one. The command prints it once. It needs a confirmation (`--yes`) for a remote database.

```bash
npm run admin:repo -w @heisenscope/api -- add-manage-token --repository-id 123 --operator "Ada Example"
npm run admin:repo -w @heisenscope/api -- revoke-manage-token --repository-id 123 --token-id <uuid>
```

A quarantine alone changes nothing in CI. For that, a workflow needs the [quarantine gate](../integrations/github-actions.md#quarantine-gate).

## Language model (optional)

Off by default. Everything else works without it. Three things are needed before anything leaves:

1. **A provider**: key and model in the API's environment, for example `GROQ_API_KEY` and `GROQ_MODEL`. Use an account without billing. The program cannot check that a key is free of charge.
2. **Clearance of the repository**, for the providers you name. Read some of its failure messages first. Redaction is best effort, and what was sent cannot be recalled. Free plans may allow the provider to use the text.

   ```bash
   npm run admin:repo -w @heisenscope/api -- allow-disclosure --repository-id 123 --provider groq --operator "Ada Example" --yes
   npm run admin:repo -w @heisenscope/api -- revoke-disclosure --repository-id 123
   ```

3. **An operator's click** on **Ask the language model**, for each set of observations.

`LLM_DAILY_CALLS` (default 50) limits all calls of a day, and 0 turns them off. One repository gets at most 20.

## What people may ask

| Question | Answer |
|---|---|
| Why does a link say the workflow and job is not available? | It names one that has no stored result for the test on that branch, for example after its reports expired. Choose one from the list |
| My branch is not in the list | The list holds the 500 most recently uploaded. When there are more, type the name into **Branch name** |
| Why has a test lost its label? | A newer report of the same workflow and job is waiting to be scored. The old label may no longer be true |
| Why are there more standings than tests? | A test counts once for each workflow and job it runs in |
| Why is a broken test far down the list? | The list is ordered by flakiness score, and a broken test is not flaky. Use the **Broken** filter |
| Is the score the chance that the label is right? | No. It is the model's probability that the test is intermittent, given its counts. It has not been calibrated |
| Why does a quarantined test still fail the build? | The workflow does not use the gate, or the quarantine is paused or not in effect. The test's page says which |
| Why is the likely cause usually unknown? | Most failure messages do not name one. The rules say so instead of guessing |
| Why do I have to enter the token again? | It is only kept in the memory of the tab |

## Tests

The end-to-end test in `apps/web/test/integration.test.tsx` starts the demo server and runs the real page against it. It needs `MONGODB_TEST_URI` and is skipped without it, except in CI.
