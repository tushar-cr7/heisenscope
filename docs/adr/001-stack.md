# ADR-001: Stack and hosting on free tiers

**Status:** Accepted (limits table updated 21 Dec 2026; remaining console numbers pending)
**Date:** 17 Dec 2026
**Deciders:** RP
**Related:** [spec.md](../spec.md) · Brief section 10 · Stack check of 17 Dec 2026

---

## Context

Heisenscope has to run in public, for free, for at least the 2027 internship and placement season. The constraints:

- **Zero cost and no credit card.** I'm a student. Any service that needs a card, even for a trial, is out.
- **Mostly MERN + TypeScript,** so about three-quarters of the work stays in a stack I'm learning and can defend in interviews.
- **A queue between ingest and scoring,** so `/ingest` returns fast and re-scoring and LLM tagging can retry (ADR-003 covers the queue itself).
- **One LLM feature** (the root-cause tagger) that must keep working when a free quota runs out, because a recruiter might open the demo during a rate-limit spike.
- **Free tiers change often.** Several of these plans are only weeks old. Railway's free plan changed on 4 Dec 2026, Gemini 2.0 Flash was shut down on 1 Jun 2026, and Cerebras started asking for a card between the brief (16 Dec) and the re-check (17 Dec). The limits I design for must be the ones my own consoles show, not ones copied from a blog.

## Decision

### Code and tooling (all open source)

| Layer | Choice |
|---|---|
| Language | TypeScript everywhere, Node.js |
| Repo layout | npm-workspaces monorepo: `apps/web`, `apps/api`, `packages/shared` |
| Frontend | React + Vite |
| API | Express, Zod for request and LLM-output validation |
| Queue | BullMQ + ioredis |
| Database access | MongoDB Node driver (or Mongoose) |
| Tests and lint | Vitest and ESLint for the app; Jest for the flaky-zoo repo |
| Local run | One Dockerfile per service + `docker-compose.yml` |
| Load test | k6 |

### Hosted services

| Layer | Service | Notes |
|---|---|---|
| Frontend | Vercel Hobby | Backup: Render or Railway static site |
| API + worker | Railway Free, **one service** | The BullMQ worker runs inside the API process. **Amended by [ADR-003](003-queue-and-worker.md):** two services, three with Redis, which is the limit of the Free plan. [Settings and cost](../operations/deployment.md). Proposed in HS-211A, not deployed |
| Redis | Railway Free, **second service** | Memory capped; not Upstash (BullMQ polling would burn its command quota) |
| Backup API host | Render free web service | Only if Railway fails; no free background workers there |
| Database | MongoDB Atlas Free cluster (formerly M0) | Batch writes, TTL on old executions |
| LLM, primary | Gemini API free tier, **Flash-Lite by default** | Flash saved for the final evaluation run |
| LLM, fallback 1 | Groq free plan | Short prompts (8K tokens/min) |
| LLM, fallback 2 | OpenRouter `:free` models | 50 requests/day without buying credits |
| LLM, last resort | Cached / demo mode | Replays stored responses from MongoDB |
| CI | GitHub Actions on public repos | App repo and zoo repo stay public |
| Errors | Sentry Developer (upgraded via Student Pack if verified) | |
| Load test | k6 locally; Grafana Cloud Free if I want hosted runs | |
| Safety net | GitHub Student Developer Pack | Atlas $50 credit, Azure $100, Heroku credit |

### Rules that follow from this decision

1. Every model call goes through one `LLMProvider` interface. Order: Gemini → Groq → OpenRouter `:free` → cached/demo mode.
2. Every LLM response is cached in MongoDB on `(model, promptHash)`, so re-running an evaluation costs nothing.
3. Model IDs are pinned in environment config, never hard-coded. A model listed as free may already be shut down.
4. LLM output is validated with Zod; on invalid output, retry once, then store `unknown`.
5. Only public or synthetic test data is sent to any LLM.
6. Executions are written in batches, with a TTL index on old rows and pre-aggregated per-test stats.

## Recorded free-tier limits

The "Docs say" column is from official pages checked on 16-17 Dec 2026. **The "My console shows" column is mine to fill in on the day I sign up**, copied from the service's own dashboard or usage page. Where the two differ, the console wins and I note it under Consequences.

| Service | Docs say (16-17 Dec 2026) | My console shows | Date checked |
|---|---|---|---|
| Vercel Hobby | 100 GB fast data transfer, 1M CDN requests, 1M function invocations a month; going over pauses the feature for up to 30 days | Hobby confirmed. Team-wide rolling 30-day usage: 2.39 MB / 100 GB fast data transfer, 329.23 kB / 10 GB fast origin transfer, 111 / 1M CDN requests, 0 function invocations. | 21 Dec 2026 |
| Railway Free | $5 usage a month, no card. 1 project, up to 3 services, 0.5 GB RAM and 1 vCPU each. Sleeps after 5-10 min with no outbound traffic. No cron. RAM $10/GB-month, CPU $20/vCPU-month | Trial confirmed: $4.93 credit and 26 days remaining, $0.0674 current usage, $0.0752 estimated bill. Plan page showed 2 vCPU and 0.5 GB RAM per service; trial usage page showed a 2 vCPU, 1 GB RAM, 1 GB disk grant. Post-trial plan and allowance remain unverified. | 21 Dec 2026 |
| Render free (backup) | 750 instance-hours a month; spins down after 15 min idle; ~1 min wake; no free background workers or cron | `TODO(RP)` (only if used) | `TODO` |
| MongoDB Atlas Free | 0.5 GB storage, 100 ops/s, 500 connections, 1 free cluster per project, pauses after 30 days with no connections, MongoDB 8.0 | Free cluster confirmed: AWS Mumbai (`ap-south-1`), MongoDB 8.0.40, 0.00 B / 512.00 MB data size, and 1 / 500 active connections. | 21 Dec 2026 |
| Gemini API (AI Studio) | Free models include Gemini 3.5 Flash, 3.1 Flash-Lite, 2.5 Pro, 2.5 Flash, 2.5 Flash-Lite, Gemma 4. Quotas only shown in AI Studio. Third-party reading (Nov 2026): Flash ~5 RPM / 20 RPD, Flash-Lite ~15 RPM / 500 RPD | Signed up 17 Dec 2026. **Available from India: yes** (AI Studio and the Gemini API). `TODO(RP)`: exact model IDs + RPM / TPM / RPD for each model I'll pin | 17 Dec 2026 |
| Groq free plan | e.g. `openai/gpt-oss-120b`: 10 req/min, 100 req/day, 8K tokens/min, 200K tokens/day | Signed up 17 Dec 2026. `TODO(RP)`: model ID + limits from console.groq.com | 17 Dec 2026 |
| OpenRouter `:free` | 20 req/min, 50 req/day without purchased credits | Signed up 17 Dec 2026. `TODO(RP)`: model ID chosen, daily limit shown | 17 Dec 2026 |
| GitHub Actions | Standard hosted runners free on public repos | `TODO(RP)`: confirm repos are public | `TODO` |
| Sentry Developer | 1 user, 5,000 errors, 5M spans, 50 replays, 5 GB logs, 30-day lookback | `TODO(RP)`: plus Student Pack upgrade if applied | `TODO` |
| Grafana Cloud Free (k6) | 500 virtual-user hours a month, 14-day retention, no card | `TODO(RP)` (only if used) | `TODO` |
| Trunk Flaky Tests (head-to-head only) | Free plan up to 5 committers, 1M test results per committer a month | Terms allow benchmarking (see below). `TODO(RP)`: sign up when the head-to-head starts | 17 Dec 2026 (terms only) |

### Day-0 checks (17 Dec 2026)

- **Sign-ups done:** Vercel, Railway, MongoDB Atlas, Gemini (AI Studio), Groq, OpenRouter. Not yet: Render, Sentry, Grafana Cloud, Trunk (only needed later).
- **Gemini from India:** supported in Google AI Studio and the Gemini API.
- **Trunk benchmarking:** the public Terms of Use at trunk.io/terms (last updated 9 Nov 2022) have no anti-benchmarking clause. The nearest restrictions are 1.2(d) no reverse engineering, 1.2(e) no scraping of the website, and 1.2(f) no copying or republishing of Trunk's own material. So publishing my own measured comparison is fine, as long as I don't scrape their site or reproduce their content. If signing up shows a separate product agreement, re-check it.

### Local Atlas integration (19 Dec 2026)

- The authenticated SRV connection and database ping succeeded locally. The API returned HTTP 200 from `/ready`, with MongoDB reported as up.
- The live server reports MongoDB 8.0.40 with an Atlas patch build, consistent with the console configuration above.

### Foundation deployment (20 Dec 2026)

- The main repository's Node 24 foundation CI passed after the Atlas configuration documentation update ([workflow run](https://github.com/tushar-cr7/heisenscope/actions/runs/50634482847)).
- Railway's trial initially required a connected GitHub account for full network access. GitHub access was authorized and the running API was able to make outbound HTTPS requests. The workspace CLI rejects a nonzero hard compute limit below $10, so a cap within the $5 trial credit could not be configured. The trial's exact expiry date and recurring allowance after it ends remain unverified. No payment method was added and no plan was upgraded.
- [Railway API](https://heisenscopeapi-production.up.railway.app/health) runs as one service in the production environment, sourced from the main branch of the application repository at its root directory. Its build and start commands target the API workspace (`npm run build --workspace=@heisenscope/api` and `npm run start --workspace=@heisenscope/api`, the long forms of `-w`). Build logs confirmed Node 24 and npm 11. The service uses Railway's assigned `PORT`, `/health` for the deployment check, `NODE_ENV=production`, the runtime `MONGODB_URI`, and the exact Vercel origin in `CORS_ORIGINS`. Repository-wide deployment triggers include changes to the shared workspace and root configuration.
- [Vercel frontend](https://heisenscope.vercel.app/) is deployed on Hobby from the main branch, at repository root, with the Vite preset, `npm ci`, `npm run build -w @heisenscope/web`, and `apps/web/dist` as output. The project Node.js version is explicitly set to `24.x`. Its production `VITE_API_URL` points to the public Railway HTTPS domain. Deployment configuration contains only the public API URL.
- Live verification returned HTTP 200 from the frontend and `/health`, and both domain TLS checks succeeded. The frontend displayed `API is reachable.` The API sent the allow-origin header for `https://heisenscope.vercel.app` and omitted it for an unrelated origin. An allowed CORS preflight returned HTTP 204.
- Atlas uses an explicit network allowlist and a database-scoped application user. Railway's outbound IPv4 address changed between the initial and CORS deployments. A temporary one-day `/32` entry for the verified current address was authorized and applied, and [the production `/ready` endpoint](https://heisenscopeapi-production.up.railway.app/ready) returned HTTP 200 with MongoDB up. The existing local access entry was preserved. This verification is valid for the observed instance while the temporary entry remains active. Redeployment, address changes, or expiry requires rechecking readiness and the applicable allowlist entry.
- A subsequent deployment again changed the working outbound address. An authenticated database ping from the updated container succeeded after the temporary allowlist entry was rotated, while the application's lazy MongoDB connection remained down following earlier failed checks. Readiness now explicitly retries `MongoClient.connect()` before the ping. A focused regression test covers recovery from an initial connection failure.
- Post-deployment Railway usage snapshot: $0.0009 current workspace usage, $0.0010 estimated bill, approximately $5 of the trial credit still available at dashboard precision. Service metrics showed 237 MB current memory and less than 0.01 vCPU. Metric-reported ceilings (1 GB memory and 20 vCPU) differ from the trial plan display above; the effective entitlement needs confirmation. The service uses one replica. Vercel's team-wide usage after deployment was 2.09 MB fast data transfer, 329.23 kB fast origin transfer, 102 CDN requests, and zero function invocations. No additional hosting resources were provisioned.

### Final deployment verification (21 Dec 2026)

- Both production services deployed successfully from `06866bb27de1d5353a1933b01dd9ef4ba8acd167`, which includes the MongoDB readiness recovery fix. [GitHub Actions CI](https://github.com/tushar-cr7/heisenscope/actions/runs/50638971743) passed its install, lint, type-checking, test and production build steps. Local verification passed all 46 tests.
- The final Railway instance initially returned HTTP 503 with MongoDB down. Its verified outbound IPv4 was different from the previous deployment. The single temporary Railway `/32` allowlist entry was updated and renewed until 22 Dec 2026 at 13:37 UTC. The previous Railway address was removed, the existing local entry was retained, and the dashboard confirmed the two active entries.
- The same running API recovered to HTTP 200 from `/ready` with MongoDB up after the Atlas update. Final checks also returned HTTP 200 from `/health` and the frontend, validated both TLS certificates, returned HTTP 204 for the allowed-origin CORS preflight, and confirmed that an unrelated origin received no allow-origin header. The deployed React application displayed `API is reachable.`
- Railway usage on 21 Dec was $0.0674 with $4.93 trial credit remaining and 26 days remaining. Current API resource metrics showed 229 MB memory and less than 0.01 vCPU. Atlas and Vercel console snapshots are recorded above. The ongoing Railway Free allowance after the trial and durable database network access remain unverified.
- The temporary Railway SSH identity used to verify the final container's public egress was removed from the account and its local files were deleted. The ignored local database configuration remains excluded from Git, the deployed environment's URI was verified in memory, and scanned API build and runtime logs contained no detected database credential patterns.

## Alternatives considered

| Option | Why not |
|---|---|
| **Cerebras** as an LLM fallback (in the brief) | As of 17 Dec 2026 its $5 credit needs a verified payment method, and access pauses after 30 days. Breaks the no-card rule. Replaced by OpenRouter `:free`. |
| **Three Railway services** (API, worker, Redis) as in the brief | $5 a month buys about 0.5 GB RAM for a full month. Three always-on services would likely overrun it, and a worker that keeps polling Redis may stop services sleeping. Merging the worker into the API process keeps it to two. |
| **Upstash Redis** | 500K commands a month free. BullMQ polls Redis even when idle, so it would exhaust that quota. |
| **Render** as primary API host | Free web services spin down after 15 min with ~1 min wake, and background workers aren't free. Kept as backup. |
| **Koyeb** | $29 card pre-authorisation that can take 7-21 days to clear. |
| **Fly.io** | New $5 plan (23 Nov 2026) doesn't say whether a card is needed. |
| **Google Cloud free trial** | Needs a card. |
| **Netlify** (frontend) | New-account free plan is a hard 300-credit cap that pauses every project. |
| **GitHub Models** (LLM) | Retired 30 Jul 2026. |
| **Gemini Flash as default model** | Free daily quota is very small (~20/day by third-party reading). Flash-Lite has a much larger quota and is enough for classification. |
| **Self-hosting on a VPS** | Costs money and adds ops work that teaches little for the target roles. |
| **A GitHub App instead of an Action** | Separate ADR; an Action is simpler to install and needs no hosted OAuth flow. |
| **Postgres instead of MongoDB** | Keeps the MERN story the brief is built on; Render's free Postgres also expires after 30 days. |

## Consequences

**Good**

- The whole system runs at ₹0 with no card, and anyone can run it locally with `docker compose up`.
- The four-step LLM chain plus the response cache means the demo survives any single provider's quota running out, and re-running evaluations is free.
- Pinned model IDs and a recorded limits table make a provider change a config edit plus one line in this ADR.

**Bad, and how I handle it**

- **Cold starts.** Railway sleeps when idle and Render takes ~1 min to wake. The Action retries uploads with backoff, and the dashboard shows a "waking the server" state plus seeded guest data.
- **Worker shares the API process.** A heavy scoring job can slow `/ingest`. Acceptable at demo scale; splitting the worker into its own service is the first change at 10x load (and is easy because BullMQ already separates them logically).
- **Railway is a 30-day trial for now.** My account got $5 credit for 30 days (from 17 Dec 2026, so it ends around 16 Jan 2027, after v1.0). Before then, check on the billing page what plan the account drops to and how much credit it gets each month. If it's less than $5 a month, plan the move to Render (API) early.
- **Railway's $5 is tight.** Cap Redis memory and check the usage page at the end of the first week. If it's running over, move the API to Render and keep Redis on Railway.
- **Atlas ~100 ops/s.** Batch writes and pre-aggregate; this also gives me a real scaling story for interviews.
- **Gemini free-tier data use.** Free prompts may be used to improve Google products, so only public or synthetic data is sent.
- **Limits will change mid-project.** Revisit this ADR if any provider changes its plan, and update the limits table with the date.

## Review triggers

Update this ADR (new row in the limits table, or a superseding ADR) if:

- any console shows a limit lower than the "Docs say" column,
- a provider starts asking for a card,
- the Railway usage page projects more than $5 for the month,
- the Railway trial ends (around 16 Jan 2027) and the account moves to a different plan,
- a pinned model ID is deprecated.
