# Deploying Heisenscope

How the API, worker, Redis, dashboard and database are configured in production. **Nothing here has been applied to a hosted service.** Deployment waits for the gates in the [production checklist](production-checklist.md).

> **Know what a merge to `main` starts.** Vercel's Git connection was removed on 30 December 2026, so the dashboard is deployed by hand. Check in Railway's service settings whether the API still deploys from `main`. Before any automatic deployment is switched on, finish steps 1–5 of the [rollout](#rollout).

## Services

| Service | Where | Starts with | Replicas |
|---|---|---|---|
| `api` | Railway, public HTTPS | `node --max-old-space-size=256 apps/api/dist/server.js` | 1 |
| `worker` | Railway, no public address | `node --max-old-space-size=256 apps/api/dist/worker.js` | 1 |
| `Redis` | Railway, private network only, no volume | See [Redis](#redis) | 1 |
| Dashboard | Vercel | Static files from `apps/web/dist` | – |
| Database | MongoDB Atlas | – | – |

The reasons and measurements are in the [HS-211A report](../reviews/hs-211a-production-preparation.md#5-recommended-hosting-architecture).

**Start with `node`, not `npm run`.** npm becomes the main process and SIGTERM does not reach the application ([Railway](https://docs.railway.com/troubleshooting/nodejs-sigterm)). The present service still uses `npm run start` and must be changed. npm also held 66 MB more in a local measurement.

### Railway settings

Enter these in each service's settings. Do not add a `railway.json`: Railway stops reading it on 1 January 2027 ([notice](https://docs.railway.com/infrastructure-as-code)).

| Setting | `api` | `worker` |
|---|---|---|
| Root directory | Repository root | Repository root |
| Build command | `npm run build -w @heisenscope/shared && npm run build -w @heisenscope/api` | The same |
| Health check path | `/health` | `/health` |
| Restart policy | On failure, 10 | On failure, 10 |
| `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | `15` | `60` |
| `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS` | `0` | `0` |
| Public domain | Yes | **No** |

- **Never use `/ready` as the health check.** Railway keeps checking after deployment and restarts a service that fails. A database or Redis outage would use up the ten restarts, and the service would stay down after the outage. Both processes recover by themselves.
- **Draining** must exceed the shutdown deadlines of 10 s (API) and 45 s (worker). A worker killed earlier loses no work, but each kill counts as a crash of the series it was scoring.
- After ten failed restarts the service stops. Watch for that; nothing restarts it.

## Variables

Templates with placeholders: [deploy/](../../deploy/README.md). Enter real values only in the hosting console, never in a file in this repository. On Railway, mark `MONGODB_URI` and `REDIS_PASSWORD` as sealed.

| Variable | Service | Value | Secret |
|---|---|---|---|
| `NODE_ENV` | API, worker | `production` | |
| `MONGODB_URI` | API, worker | `mongodb+srv://…/heisenscope` for the runtime user | **Yes** |
| `REDIS_URL` | API, worker | `${{Redis.REDIS_URL}}` | **Yes** |
| `CORS_ORIGINS` | API | The dashboard's exact HTTPS origin | |
| `PORT`, `WORKER_HEALTH_PORT` | Worker | The same number, for example `8080` | |
| `REDIS_PASSWORD` | Redis | Random, at least 32 characters | **Yes** |
| `VITE_API_URL` | Vercel, Production | The API's public HTTPS address | |
| `HEISENSCOPE_UPLOAD_TOKEN` | GitHub, in the uploading repository | From `add-token` | **Yes** |

With `NODE_ENV=production` both processes refuse to start on an unsafe value and name the variable without printing it:

| Refused | Because |
|---|---|
| `CORS_ORIGINS` with `http://`, a path or `*` | Only exact HTTPS origins may read answers |
| `MONGODB_URI` without TLS or login, or with certificate checks switched off | The connection would not be protected |
| `REDIS_URL` without password, or with `redis://` outside `*.railway.internal` | The same. Railway encrypts its private network itself |

The dashboard build refuses an `http://` API address. Addresses on the same computer are exempt from all of these rules.

**HTTPS.** Vercel and Railway terminate TLS and redirect plain HTTP. Railway always sets `X-Forwarded-Proto: https`, so the API cannot detect a plain request and does not try. The redirect comes too late for a token that was already sent. The Action and the dashboard build therefore refuse plain HTTP themselves.

## MongoDB Atlas

**Two users.** Neither may reach another database.

| User | Role on `heisenscope` | Used by |
|---|---|---|
| Runtime | `readWrite` | API and worker |
| Operator | `readWrite` and `dbAdmin` | Migrations, from an operator's computer |

Uploads, scoring, dashboard reads, status and ordinary restarts were tested with `readWrite` alone on a local server. Changing an existing validator needs `dbAdmin`, so **run the migration before deploying a release that changes the schema**. Otherwise `/ready` reports `schema: "not_ready"` and uploads fail.

### Network access

The earlier `/32` entry was temporary. It is no solution: Railway's outbound address changed with each deployment, and a one-day entry expires.

| Option | Durable | Cost | Exposure |
|---|---|---|---|
| Railway static outbound IPs as `/32` entries | Yes | Railway Pro | Railway may share these addresses with other customers |
| Private endpoint | Yes | Atlas M10 or larger | None |
| `0.0.0.0/0` | Yes | None | Anyone may try to log in. Only TLS and the password protect the data |
| Temporary `/32` for the current address | **No** | None | Small |
| A script that adds the current address through the Atlas API | Partly | None | The service would hold credentials that administer the project |

**Recommendation:** static outbound IPs. They keep the allowlist closed. They cost money, which ADR-001 excludes, so this is an owner decision and is **open**. Until then use a temporary `/32` for verification only, with an expiry, and accept that `/ready` turns 503 when the address changes. Opening `0.0.0.0/0` is the only free durable option. It broadens access and needs the owner's explicit approval. If chosen: a new random password for the runtime user, no other database in the project, and an Atlas alert on connections.

## Redis

Use the official `redis:8.2` image, the version that CI tests. Set `REDIS_PASSWORD` and `REDIS_URL=redis://default:${{REDIS_PASSWORD}}@${{RAILWAY_PRIVATE_DOMAIN}}:6379` on the service, and start it with:

```sh
/bin/sh -c 'exec redis-server --requirepass "$REDIS_PASSWORD" --maxmemory 64mb --maxmemory-policy noeviction --save "" --appendonly no'
```

- `noeviction` is required by BullMQ. With another policy Redis would silently drop jobs.
- **No volume and no persistence.** BullMQ recommends persistence because it normally holds the only copy of a job. Here MongoDB does, and the worker finds lost work within 30 seconds.
- 64 MB is an assumption. Redis was not available for the measurements.
- Do not enable public access. If Redis ever moves elsewhere, use `rediss://`.

## Vercel

| Setting | Value |
|---|---|
| Root directory | Repository root |
| Install | `npm ci` |
| Build | `npm run build -w @heisenscope/web` |
| Output | `apps/web/dist` |
| Node.js | 24.x |
| `VITE_API_URL` | Production scope only |

[vercel.json](../../vercel.json) sets the security headers, and Vercel reads it from the directory that is deployed. Its `connect-src` names the API's address. **If that address changes, change it there and in `VITE_API_URL` together**, or the browser blocks every request.

The address becomes part of the page, so changing it needs a new build. Preview deployments have no allowed CORS origin and cannot read the API. Keep it that way.

## Health and alerts

| Question | Look at |
|---|---|
| Is the process running? | `/health` of the API or worker |
| Can the API store uploads? | `/ready` of the API: database and schema. The queue state is shown but does not count, because uploads work without it |
| Can the worker score? | `/ready` of the worker, with the reasons if not |
| Is work progressing? | `npm run admin:scoring -w @heisenscope/api -- status`, field `attention` |

Alert on the worker's log event `worker.status` at level `warn`. It appears once a minute and names every condition that needs a person. See the [runbook](scoring-worker.md#check-its-health). Alert as well when the event is missing for five minutes.

## Rollout

Steps 1–4 change nothing that runs. Step 5 needs a maintenance window if there is data.

1. Pass every gate in the [checklist](production-checklist.md), including the [release-candidate workflow](release-candidate.md) at the commit to be deployed.
2. Record the usage page, plan and credit of Railway, and the free storage of Atlas.
3. Decide on network access. Create both database users.
4. From an operator's computer, look at the database, which changes nothing:
   ```bash
   # MONGODB_URI holds the operator user
   npm run admin:migrate -w @heisenscope/api -- plan --yes
   ```
   A new installation shows one step, `schema`. **Stop if there is any blocker or a `rebuild` step.**
5. Stop every service that writes to this database, above all an earlier release: the migration cannot see those. Take a snapshot if there is data. Atlas Free offers none as a supported feature, so use `mongodump`. Then apply:
   ```bash
   npm run admin:migrate -w @heisenscope/api -- apply --yes --database heisenscope --writers-stopped
   ```
6. Create `Redis`. Then change `api`: variables, start command and draining. Deploy it. Expect `/ready` to answer 200 with `schema: "ready"` and `queue: "up"`.
7. Create `worker` and deploy it. Expect `worker.started`, `queue.connected`, and a `worker.status` at level `info` within two minutes.
8. Deploy the dashboard. Check that its origin is allowed and another one is not.
9. Register one test repository and follow the [hosted Action check](../integrations/github-actions.md#verify-the-action-on-github).
10. Watch memory, restarts, Atlas operations per second and Railway cost for 24 hours before registering another repository.

## Rollback

| Situation | Do this |
|---|---|
| The dashboard is broken | Promote the previous Vercel deployment |
| The worker misbehaves | Stop the `worker` service. Uploads are kept and wait. Scores that went stale stop being shown as current |
| Redis misbehaves | Restart it empty. Nothing is lost |
| The API is broken **before** any upload was stored | Redeploy `06866bb` with its old start command. It uses no collection |
| The API is broken **after** uploads were stored | Fix forward. If that takes long, redeploy `06866bb`: uploads then fail with 404 and stored data stays untouched |
| A migration stopped halfway | Keep the services stopped and run the same command again. Every step can be repeated |

> **Do not roll back to a commit between `382900f` and `9917c3a`.** They accept uploads but reject a field that this release adds to test names. This was tested with the real old code: each of the three schema releases starts, and then refuses the next upload of a known test with `DATABASE_ERROR`.

The Action never fails a job because of an outage unless `fail-on-error` is set, and an upload that GitHub reruns is stored once.

**Stop and roll back if** `/ready` stays 503 for ten minutes, `deadSeries` rises, either service restarts more than three times in an hour, memory passes 450 MB, or projected cost passes the monthly credit.

## What is confirmed and what is not

Read on 27 December 2026. The provider's console has the last word.

| Fact | Source |
|---|---|
| Free: up to 3 services in 1 project, 0.5 GB RAM and 1 vCPU each, $5 of usage a month. Services stop when it is used up | [Railway plans](https://docs.railway.com/reference/pricing/plans), [Free plan](https://docs.railway.com/pricing/free-plan) |
| RAM $10 per GB-month, CPU $20 per vCPU-month | [Railway plans](https://docs.railway.com/reference/pricing/plans) |
| "On failure" is limited to 10 restarts on Free and Trial, and "always" is unavailable | [Railway restart policy](https://docs.railway.com/deployments/restart-policy) |
| Health checks continue after deployment | [Railway health checks](https://docs.railway.com/deployments/healthchecks) |
| Private traffic is encrypted with WireGuard | [Railway private networking](https://docs.railway.com/networking/private-networking/how-it-works) |
| Static outbound IPs need the Pro plan and may be shared | [Railway static IPs](https://docs.railway.com/reference/static-outbound-ips) |
| Atlas Free: 0.5 GB, 500 connections, throttled above 100 operations per second, no private endpoint, backups only as a private preview | [Atlas limits](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/) |
| Queues need `noeviction` | [BullMQ](https://docs.bullmq.io/guide/going-to-production) |

**Assumed, to be checked in the console:** the plan and credit after the trial ends around 16 January 2027. Railway's default draining and overlap times, which its pages do not state. How Atlas counts bulk writes towards its limit. Whether 64 MB is enough for Redis. Memory on Linux: Railway showed 229–237 MB for the earlier API alone, more than local measurements suggest.
