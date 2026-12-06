# ParikshaHub

ParikshaHub takes the Saptagiri State Recruitment Board exam from application to final selection: fees, centre
allocation, admit cards, answer sheet scanning, scoring, answer key objections, result publication and notifications.
It is built so that last year's failures cannot happen again.

- **Walkthrough video (3 min):** _<video link>_
- **No public deployment.** Algohire's update said none is needed: everything, demo data included, runs locally
  with one command (below).

## Run it

You need Docker (with Compose v2). Nothing else.

```sh
git clone https://github.com/AbdulKaleemShaik/parikshahub.git && cd parikshahub
docker compose up --build
```

Open **http://localhost:8080**. The first build takes a few minutes. The `seed` container then loads demo data: 60
centres, about 3,000 candidates who have taken the exam, keys, objections and a result that goes live two minutes after
seeding. When it finishes it prints `Done.` and exits (`docker compose logs -f seed`).

The stack runs 25 containers:
- Postgres, Redis and an S3 store (SeaweedFS)
- six services, plus two read replicas of the query service
- ten kinds of worker, some with two copies
- the simulators
- an nginx gateway that also serves the React app

### Demo logins

| Role | Username | Password | What to look at |
|---|---|---|---|
| Candidate | `SSRB260000001` (Asha Kumari, born 1999-08-15) | `candidate@123` | Application, fee, admit card, answers, objection (upheld and refunded), result with history |
| Candidate (accessibility) | `SSRB260000002` (Ravi Teja) | `candidate@123` | Ground-floor seat |
| Board admin | `admin` | `admin@123` | System tab: invariants, queues, alerts, clock |
| Controller | `controller` | `controller@123` | Centres, allocation runs, cancel a centre, admit card release |
| Finance | `finance` | `finance@123` | Payments, duplicates, refunds, reconciliation |
| Subject expert | `expert` | `expert@123` | Answer keys and what each change does |
| Sheet reviewer | `reviewer` | `reviewer@123` | Manual review queue |
| Helpdesk | `helpdesk` | `helpdesk@123` | "Where is my admit card?", "why did my marks change?" |
| Scanning hub | `hub01` … `hub30` | `hub@123` | Upload a batch (simulated hub) |
| Department | `d01` … `d40` | `dept@123` | Selected candidates, revisions |

Anyone can check a result at **Results** (registration number + date of birth) or an admit card's QR at **Verify**.
These are demo credentials for a fictional board. All names and numbers are generated.

## Tests, scenarios, load test

All three run in containers against the running stack:

```sh
docker compose run --rm tests                    # unit, property and live tests (vitest)
docker compose run --rm scenario                 # all 18 scenarios, seed 42, then every invariant
docker compose run --rm scenario node --import tsx scenarios/cli.ts --seed 7 --scale small --only 4,11
docker compose run --rm loadtest                 # builds a published result, then hammers result lookups
```

- The scenario runner **resets all data** before each scenario. Reload the demo afterwards with
  `docker compose run --rm seed node --import tsx scripts/seed-demo.ts --fresh`.
- Scales: `tiny` (300), `small` (1,500), `medium` (20,000). The same seed gives the same run.
- Scenarios 4 and 11 arm a real crash: the worker process exits halfway through a job, Docker restarts it, and the job
  is picked up again.

Without Docker (Node 24, with Postgres, Redis and S3 from `docker compose up -d postgres redis s3`):

```sh
npm ci
npm run test:unit
SERVICE=all ROLE=all PORT=8080 STATIC_DIR=web/dist EMBED_SIMULATORS=1 SIMULATOR_URL=http://localhost:8080/sim npm run dev
NO_CHAOS=1 npm run scenario -- --scale tiny      # in one process, a "killed worker" would kill everything
```

## Scale it, break it

```sh
docker compose up -d --scale eval-scoring=4 --scale exam-cards=4   # more copies of any worker
docker compose kill exam-cards                                     # kill a component; it restarts, jobs resume
scripts/chaos.sh stop-scoring                                      # results stay up with evaluation down
scripts/chaos.sh kill-mid-job exam-admit-cards                     # next card worker dies mid-job
scripts/chaos.sh department-down D03                               # department endpoint returns 503
scripts/chaos.sh gateway duplicate_one_late                        # gateway sends a second callback an hour late
scripts/chaos.sh invariants                                        # every invariant, from every service
```

The simulators take the same switches over HTTP: `POST /sim/config`. See `src/simulators/server.ts` for every one.

## A lighter way to try it

If a machine cannot spare the memory for the full stack, the whole platform also runs in **one container**: Postgres,
Redis, the S3 store and every service in one process, with demo data seeded on boot. Test endpoints (clock, reset,
chaos) are off there, so use the full stack for tests, scenarios and killing components.

```sh
docker build -f deploy/allinone/Dockerfile -t parikshahub-demo .
docker run -p 7860:7860 parikshahub-demo        # http://localhost:7860, ready in about 3 minutes
```

Production would use the compose topology (see [docs/operations.md](docs/operations.md)).

## Documents

| Document | What is in it |
|---|---|
| [docs/solution.md](docs/solution.md) | Requirements we derived, conflicts and decisions, architecture, boundaries, decision records, scenario status, limitations, use of AI |
| [docs/events.md](docs/events.md) | Every event and queue: shapes, versions, producers, consumers, retries; department webhook signatures |
| [docs/openapi.yaml](docs/openapi.yaml) | Every HTTP endpoint |
| [docs/operations.md](docs/operations.md) | Deployed setup, admit card release and result day, scaling, failure modes, monitoring, cost |

## Repository map

```
src/
  main.ts                 one entry point; SERVICE / ROLE pick what a process runs
  common/                 outbox, inbox, queues, events, clock, auth, signing, chaos
  services/<name>/        service.ts (routes, handlers, workers), schema.ts, migrations/
  simulators/             gateway, SMS, WhatsApp, hubs, departments
web/                      React + Vite app (one app, a screen per role)
scenarios/                scenario runner: fixtures, the 18 scenarios, invariant checks
tests/unit/               scoring, normalisation, allocation (incl. 9 lakh), property tests
tests/scenarios/          the scenarios under vitest, live random-sequence test, privacy
loadtest/                 result-day lookup test
deploy/                   nginx gateway, S3 config
```

## Stack

React + Vite · Node 24 + Express + TypeScript · PostgreSQL 16 with Drizzle migrations · Redis 7 · BullMQ (broker and
queues; see DR1 in the solution document for why) · SeaweedFS (S3) · nginx · vitest + fast-check · autocannon.
