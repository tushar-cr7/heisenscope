# Operating the scoring worker

The worker turns stored uploads into scores. Uploads are accepted and kept without it. See [ADR-003](../adr/003-queue-and-worker.md) for the design.

## Run it locally

You need MongoDB, Redis 6.2 or newer, and Node 24. Use one of these for Redis:

```bash
# Docker
docker run -d --name heisenscope-redis -p 127.0.0.1:6379:6379 redis:8.2 redis-server --maxmemory-policy noeviction

# WSL or Linux
sudo apt-get install redis-server
redis-server --bind 127.0.0.1 --maxmemory-policy noeviction
```

Then:

1. Run `npm ci`.
2. Copy `apps/api/.env.example` to `apps/api/.env` and set:

   ```
   MONGODB_URI=mongodb://127.0.0.1:27017/heisenscope
   REDIS_URL=redis://127.0.0.1:6379
   ```

3. Start the API and web app with `npm run dev`.
4. In a second terminal, start the worker with `npm run dev:worker -w @heisenscope/api`.

The worker logs `worker.started`, then `queue.connected`. For a production build, run `npm run build` and then `npm run worker -w @heisenscope/api`.

If several deployments share one Redis, give each its own `SCORING_QUEUE_PREFIX` (letters, digits, `-` and `_`). Its API, worker and admin commands must all use the same one. The default is `heisenscope`.

### Run every test

Set `MONGODB_TEST_URI=mongodb://127.0.0.1:27017` and `REDIS_TEST_URL`. Both must be loopback addresses. Without a variable, its tests are skipped; in CI that is an error.

The queue tests need a **disposable Redis of their own**, not the one you develop with:

```bash
docker run --rm -d --name heisenscope-test-redis -p 127.0.0.1:6399:6379 redis:8.2
REDIS_TEST_URL=redis://127.0.0.1:6399 npm test
docker stop heisenscope-test-redis
```

They refuse to start if that server holds any data, and change nothing then. They write only under a random prefix, cut only connections named with it, and check after each test that foreign keys and a foreign connection are untouched. After an interrupted run, start a fresh container.

## Check its health

The commands below read `MONGODB_URI` and `REDIS_URL` from the environment, not from `.env`. Add `--yes` for a database that is not local.

```bash
npm run admin:scoring -w @heisenscope/api -- status
```

| Field | Meaning |
|---|---|
| `pendingUploads`, `oldestPendingMs` | Backlog and its age. Counts stop at 10,000 |
| `futureDatedUploads` | Part of the backlog that is dated more than ten minutes ahead and therefore left out |
| `retryingSeries`, `deadSeries` | Failed series that will retry, and those that need you |
| `liveWorkers`, `activeWorkers` | Workers heard from in the last minute, and those scoring now. **This proves only that they run** |
| `lastReconciledMs`, `lastProgressMs` | Time since a live worker last finished a reconciliation, and last stored scores. `null` means never |
| `stalledWorkers` | Workers that had due work for over five minutes and scored none of it. It clears when a batch is scored, or when a complete sweep finds nothing due |
| `pausedRepositories` | Repositories you paused |
| `unfinishedOperations` | Repositories with a purge or reset that is running or was interrupted |
| `queue` | Waiting, active and delayed jobs and the global concurrency, which should be 1. Or `unreachable`, `denied` by Redis permissions, or `null` without `REDIS_URL` |

`status` only reads. It is safe against any deployment and works with a read-only Redis account.

| `attention` | What needs a person, with a count. **Healthy means that this is empty** |

| In `attention` | Meaning |
|---|---|
| `NO_LIVE_WORKER`, `NEVER_RECONCILED` | No worker runs, or none has completed a pass. Look for `scoring.reconcile_failed` in the log |
| `STALLED_WORKERS` | A worker is alive but achieves nothing |
| `DEAD_SERIES`, `RETRYING_SERIES` | See [Recovery](#recovery) |
| `UNFINISHED_OPERATIONS` | A purge or reset runs or was interrupted. Uploads and scoring wait for it. See [Interrupted commands](#interrupted-commands) |
| `FUTURE_DATED_UPLOADS` | See "Wrong clocks" below |
| `OLD_BACKLOG` | The oldest upload has waited over 15 minutes |

**The worker's own state.** With `WORKER_HEALTH_PORT` set, the worker answers `/health` while it runs, and `/ready` with 200 or with 503 and the reasons:

| Reason | Meaning |
|---|---|
| `DATABASE_DOWN`, `QUEUE_DOWN` | A connection is missing. Resumes on its own |
| `NOT_INITIALIZED`, `SCHEMA_CONFLICT` | Collections or indexes are not ready. A conflict needs the [migration](#upgrade-a-database) |
| `NEVER_RECONCILED`, `RECONCILIATION_LATE` | No recent complete pass |
| `STALLED` | Due work and no scores for five minutes, measured over complete sweeps |
| `NOT_CONSUMING`, `STOPPING` | The queue loop ended, or the worker is shutting down |

Never let a host restart the worker because of `/ready`. Restarting repairs none of these except `NOT_CONSUMING`, for which the process ends by itself.

Logs are one JSON object per line. They contain IDs, counts, durations and codes only. Error names, codes and identifiers are checked against fixed lists and formats before they are written. Anything unknown appears as `UNRECOGNIZED_ERROR` or `INVALID`, never as its original text.

| Event | Meaning |
|---|---|
| `scoring.job_completed` | Includes `status`, `durationMs`, and `pendingMs`: how long the oldest upload had waited |
| `scoring.job_failed` | Will retry after `retryInMs` |
| `scoring.series_dead` | **Needs an operator** |
| `scoring.reconciled` | A pass found something to do |
| `scoring.enqueue_failed`, `queue.unavailable`, `scoring.reconcile_failed` | A dependency is down. Work is safe and resumes on its own |
| `scoring.job_failed` with `ATTEMPT_ABANDONED` | A worker went silent while scoring this series. `crashes` says how often |
| `scoring.failure_unrecorded`, `scoring.attempt_unsettled` | MongoDB failed at the very end of a job. The lease runs out and the series continues |
| `worker.job_stalled` | A worker disappeared during a job |
| `worker.status` | Every minute: readiness, totals, backlog and queue counts. Level `warn` if anything needs attention, with the reasons in `attention`. **Alert on this** |
| `worker.shutdown_timed_out` | Forced exit. Work is safe, and the interrupted attempt counts as one crash |

## Recovery

List the failed series of one repository, using its GitHub repository ID:

```bash
npm run admin:scoring -w @heisenscope/api -- list-failed --repository-id 123 [--limit 200] [--after <next>]
```

It prints up to 200 entries. If `truncated` is true, run it again with `--after` and the value of `next`.

| `code` | What to do |
|---|---|
| `HORIZON_POISONED` | `reset-series` |
| `ATTEMPT_ABANDONED` | The worker died five times on this series. Look for memory limits and restarts at the times of `lastFailedAt`, fix the cause, then `retry` |
| Anything else | Fix the cause first, then `retry`. If derived data is damaged, `reset-series` |

```bash
# Try dead series again: all of them, or one
npm run admin:scoring -w @heisenscope/api -- retry --repository-id 123 [--series-id <hex>]

# Delete one series' scores and rebuild them from its stored runs
# Stop the API and the worker first, see "Pause and purge"
npm run admin:scoring -w @heisenscope/api -- reset-series --repository-id 123 --series-id <hex> --writers-stopped
```

A running worker picks up the change on its next pass, within about 30 seconds.

- **`retry` with a series** also ends a waiting period or a running attempt. The worker that held it cannot affect the new one.
- **After a crash** a series waits up to a minute for the lease to end, then backs off. This is normal and needs no action.

**Wrong clocks.** Only MongoDB's clock decides when work is due, so a wrong API or worker clock needs no repair of retries. A deadline or lease that lies implausibly far ahead is ignored. If `futureDatedUploads` is not zero, correct the clock of the CI runner that sent them. These uploads count once their date arrives, otherwise they expire 90 days after receipt.

**Poisoned horizon.** Before HS-209, one scoring call with a wrong clock could push a series' time into the future for good, and its new evidence counted for nothing. The worker now refuses a scoring time more than ten minutes from MongoDB's clock, and marks an already damaged series dead with this code. `reset-series` keeps all runs and rebuilds from them.

## Pause and purge

> **Production:** `purge-storage --execute` and `reset-series` refuse to run against anything but a database on this computer. See the [production checklist](production-checklist.md#blocker-keep-destructive-operations-disabled).

```bash
npm run admin:scoring -w @heisenscope/api -- pause --repository-id 123
npm run admin:scoring -w @heisenscope/api -- resume --repository-id 123
```

`purge-storage` and `reset-series` are **maintenance**. Nothing else may write to the database meanwhile.

1. Stop the API, the worker and every other program that writes to this database.
2. Preview the purge:
   ```bash
   npm run admin:repo -w @heisenscope/api -- purge-storage --repository-id 123
   ```
3. Run it. `--writers-stopped` is your confirmation of step 1:
   ```bash
   npm run admin:repo -w @heisenscope/api -- purge-storage --repository-id 123 --execute --yes --writers-stopped --confirm-repository-id 123
   ```
4. Start the services again.

If a service of this release still runs, the command protects itself: it blocks new uploads and scoring for the repository, and waits up to 90 seconds for those in progress. Uploads get 503 with `Retry-After: 30`, and the Action tries again. **Earlier releases are not detected.** Your own pause is separate: these commands do not remove it, and `resume` does not cut them short.

| Message | What to do |
|---|---|
| "First stop the API …" | Do step 1, then add `--writers-stopped` |
| "did not drain in time" | A worker was still scoring this repository. Nothing was changed. Stop the worker and try again |
| "Uploads to this repository have not ended" | The processes named are still storing uploads. Nothing was changed. Stop the API and try again |
| "still executing earlier writes" | Nothing was changed. Try again shortly |
| "is running or suspended" | Another command holds the repository. Wait for it, or end its process and see below |
| "must be completed first" | See below |
| "Something removed the hold" | Somebody edited the database by hand. Find out who, then run the command again |
| "disabled outside a local database" | See the note above. Nothing was changed |

### Interrupted commands

An interrupted purge or reset keeps the repository closed for uploads and scoring. **It never ends by itself and no other command takes over.** Recover it on the computer on which it ran:

1. Make sure that its process has ended. A suspended process counts as running: resume it and let it finish, or end it.
2. Run the same command again. It refuses, and names the ID of the interrupted operation.
3. Repeat it with that ID, for example `--recover 65f0c1d2e3a4b5c6d7e8f901`.

A purge also completes an interrupted reset. A reset completes only a reset of the same series.

If the message still says "is running or suspended", then the process exists, ran on another computer, or belonged to an earlier release. **Do not remove the hold from the database by hand** to get around this: the old command could wake up and delete.

## Upgrade a database

A new release creates missing collections and indexes by itself. Use the migration when `/ready` or the log says `SCHEMA_CONFLICT`, when validators changed and the services log in without `dbAdmin`, or when the data is large, because the services give each index only ten seconds.

1. Stop the API, the worker and every other program that writes to this database. This matters most for earlier releases, which the migration cannot see.
2. See what is needed. This only reads:
   ```bash
   npm run admin:migrate -w @heisenscope/api -- plan
   ```
3. Take a backup if there is anything to lose.
4. Apply it:
   ```bash
   npm run admin:migrate -w @heisenscope/api -- apply --writers-stopped
   ```
5. Start the new release.

`MONGODB_URI` comes from the environment. A remote database needs `--yes`, and for `apply` also `--database <name>`. After an interruption run `apply` again: it looks at the database each time and does what is left.

| Step in the plan | What it does |
|---|---|
| `retire-indexes` | Drops exactly the listed indexes of earlier releases. Name and complete definition, with every option, must match. Both are checked again just before each one is dropped |
| `schema` | Creates collections and indexes, updates validators |
| `identities` | Gives older uploads their `seriesId` and asks for scoring |
| `revisions` | Gives waiting uploads a request revision |
| `rebuild` | Deletes scores, series state and failure records in an older layout. The uploads behind them are asked to be scored again **first**. Needs `--approve-rebuild` and works only on a local database until destructive commands are approved |

| Blocker | What to do |
|---|---|
| `LIVE_WORKERS`, `LIVE_UPLOADS` | Stop the worker or the API and wait a minute |
| `UNFINISHED_OPERATION` | A purge or reset is running or was interrupted. [Complete it](#interrupted-commands) with the release that started it |
| `UNKNOWN_INDEX` | An index has a name or key that this release or an earlier one uses, but another definition, for example because it was hidden. Decide yourself whether to drop it |
| `INVALID_SOURCE_ROWS` | Repositories, uploads or test names that this release cannot read. The migration never deletes these. Investigate |

It never drops a collection and never deletes an upload, a repository, a token or a test name. Indexes that it does not know are listed as `unmanaged` and stay.
