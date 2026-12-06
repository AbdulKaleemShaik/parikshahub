# Operations

How ParikshaHub is deployed, how it behaves on the two heavy days (admit card release and result day), what breaks
first, and roughly what it costs. Numbers marked *measured* come from this repository's tests on one machine (6 vCPU,
14 GB RAM, Docker Desktop, every container on that one host). The rest are estimates, and say how they were derived.

## 1. Deployed setup

**Production shape** (`docker-compose.yml` is the same topology on one host):

| Component | Copies (normal → peak) | Notes |
|---|---|---|
| nginx gateway | 2 → 4 behind a load balancer | static app, `/api/<svc>` routing, per-IP limit on result lookups |
| applicant, payment, exam, evaluation, notification APIs | 2 each | stateless; each also runs its outbox relay and event consumer |
| query-api | 1 (+1 standby) | applies events to the read models, in order |
| query-read | 2 → 12 | stateless read replicas (`API_ONLY=1`); the only thing candidates hit on result day |
| exam `admit-cards` workers | 0 → 24 | scaled up for release, down after |
| evaluation `omr` / `scoring` workers | 0 → 16 / 0 → 16 | scan nights and re-scoring |
| notification `sms` / `whatsapp` | 1 / 1 → 4 | SMS is capped by the vendor, not by us |
| Postgres | primary + 1 replica | one schema per service; read replica feeds query-read on result day |
| Redis | primary + replica (AOF) | queues, clock offset, result cache |
| Object store | S3 (or any S3-compatible) | sheet images, photos, admit cards, snapshots |

**What runs today.** No public deployment was required for this assessment (Algohire's update), so the system is run
locally: `docker compose up --build` is the production topology above on one host. For a machine with little memory,
`deploy/allinone` packs everything into one container and one process (`SERVICE=all ROLE=all`), with test endpoints off
(`ALLOW_TEST_ENDPOINTS=false`) and demo data seeded through the public APIs (`ALLOW_FIXTURES=true`).

## 2. Admit card release

**Load.** 9 lakh PDFs to generate. Then about 9 lakh downloads in 48 hours, front-loaded: assume 25% in the first two
hours, which is about 30 downloads/s, with peaks of perhaps 150/s.

**How it runs.**
1. The controller presses *Release*. One transaction marks every card `queued` and writes chunk jobs (200 cards each,
   about 4,500 jobs) to the outbox.
2. Card workers take chunks: render PDF → S3 → mark `ready` → publish `exam.admit_cards_issued`.
3. Query consumes that event, and the candidate sees "ready". Notification sends one SMS only for a *reissued* card
   (moved seat or new photo). The first release is announced publicly, not per candidate.

**Measured** (scenario 4, `medium` scale, 2 card workers, one of them killed mid-run): **20,000 cards in 113 s**, about
176 cards/s, or 88/s per worker including the 30 s stall while the killed worker's lock expired. No gaps, no duplicates.

**At 9 lakh:** at the same rate, 2 workers would take about 85 minutes. 24 workers (1 vCPU each) give about 2,000
cards/s on paper; allowing for Postgres and S3 write contention, plan on **15–20 minutes** for the whole run. The scaling
limit moves from PDF rendering (CPU) to Postgres writes somewhere along the way. We measured only up to 2 workers on
one host; that is an estimate, not a measurement.

**Priorities.** A reissue (photo change, moved seat) is a priority-1 job in the same queue as the bulk run (priority 10).
It is taken by the next free worker, ahead of every queued bulk chunk. Measured in scenario 5: the reissued card was
ready while about 100 bulk cards were still queued.

**Downloads during generation** (scenario 6). "Where is my card" is served by the query read model: queued, plus the
position and the run's progress. It never touches the exam service or the workers. 2,000 concurrent status lookups
during generation gave 0 errors. The PDF itself is streamed from S3 through query-read with authorisation.

**What breaks first.**
- *CPU on card workers*. That only makes the run take longer; nothing is lost.
- *Postgres write rate*, at around 30+ workers. Each chunk is one update of 200 rows plus one outbox row.
- *A killed worker*: its chunk's lock expires (30 s), and another worker takes the chunk again. Cards already `ready` in
  that chunk are skipped, so there are no duplicates (scenario 4 kills a real process).

## 3. Result day

**Load.** 20 lakh lookups in the first hour is 555/s on average. Assume a peak of 5× in the first minutes: about
**3,000 lookups/s**. Plus 9 lakh notifications and about 40 department webhooks.

**How it runs.**
- The revision is prepared and staged hours or days before. Merit, snapshot and checksum are computed by the results
  worker, and the event pushes it to query and notification with `publishAt`.
- At the minute nothing runs. Every lookup compares `publishAt` with the clock, so everyone sees it at once.
- Notifications start from the same comparison in the notification loop.
- Lookups touch only query-read, Postgres (indexed by regNo) and a Redis cache (10 min per candidate).
  **Evaluation can be completely down** (scenario 12; the measurements below were taken with every evaluation container
  stopped).

**Measured** (*result lookups*, `small` scale published result, 1,000 distinct candidates, 10% wrong dates of birth,
2 query-read replicas on the same host as everything else, evaluation stopped):

| Connections | Lookups/s | p50 | p90 | p99 | 5xx |
|---|---|---|---|---|---|
| 50 | 5,771 | 7 ms | 12 ms | 19 ms | 0 |
| 100 | 5,889 | 15 ms | 23 ms | 36 ms | 0 |
| 200 | **7,606** | 24 ms | 34 ms | 51 ms | 0 |
| 400 | 6,680 | 56 ms | 73 ms | 117 ms | 0 |

**Where it starts to struggle:** past about 200 concurrent connections on this host, throughput falls and latency
climbs. The replicas are CPU-bound (Node is single-threaded per process), and they share 6 vCPUs with Postgres, Redis and
the load generator. The same test against a single all-in-one process (no replicas, no cache warm-up) gave 720/s,
p99 266 ms at 100 connections. Replicas are the lever.

**Sizing for result day:** 3,000/s peak ÷ about 3,000/s per vCPU-replica (measured, with headroom) means 4–6 query-read
replicas of 1 vCPU, plus a Postgres read replica. We would run 12 so that losing a zone still leaves enough. Result pages
are `private, max-age=30` per candidate, so a CDN cannot cache them, by design. The static app and assets are
CDN-cached.

**Through the gateway**, lookups are limited to 10/s per IP (burst 20). Measured: from one IP, 106 of 257,657
requests in 10 s were served and the rest got 429, with no 5xx. This stops date-of-birth guessing. A shared NAT (a
college) could hit it; the limit is a config value.

**Notifications** (C1 in the solution document). 9 lakh in 30 minutes cannot go by SMS at 100/s: SMS carries about
1.6 lakh in the window, and WhatsApp carries the rest. A missing receipt falls back to the other channel once. The SMS
worker is paced by a queue-wide limiter, so adding SMS workers never exceeds the vendor's rate. A 429 puts the
message back and pauses the queue.

**Departments.** About 40 signed webhooks, each in order per department, with retry and backoff for as long as it takes.

## 4. How marks and money stay correct

| Risk | Guard |
|---|---|
| Fee charged twice | One live fee payment per applicant (partial unique index); any second capture becomes `duplicate_captured` and is refunded once (refund unique per payment, gateway idempotency key = refund id). The gateway ledger is checked by the scenario runner. |
| Callback lost or late | Reconciler asks the gateway every 15 s about open orders; "captured" is monotonic, so a late callback is a no-op. |
| Sheet scored twice | Score primary key (sheet, key); one read sheet per candidate per shift (partial unique). |
| Key applied to some shifts only | The publication gate requires a final key for all three shifts and every sheet scored against it. |
| Wrong result published | Results are only ever added as new numbered revisions; each has a checksum; a merit list can be rebuilt and compared (scenario 18). |
| Crash between state and event | Transactional outbox; inbox dedupe on the consumer. |

Daily checks: every service's `/ops/invariants` is polled (it is cheap: counts and anti-joins). Any `ok: false` pages
someone.

## 5. Queues: draining and failure

- **Back-pressure:** the notification dispatcher keeps at most 30 jobs queued per channel and leaves the rest as rows in
  Postgres. Slow vendors therefore never fill Redis. Card and scoring chunks are created as a run in one go, but they
  are small (one id list each).
- **Retries:** exponential backoff, 8 attempts for events and 3–5 for jobs, then `<queue>.dlq` plus an alert. Redrive
  with `POST /api/<svc>/ops/dlq/<queue>/redrive` after a fix.
- **Poison input** (a corrupt sheet, scenario 16) fails alone and is flagged for review. It never blocks the queue.
- **Drain before deploy:** workers stop taking jobs on SIGTERM and finish the current one (BullMQ close). A job that is
  cut off is retried after its lock expires.
- **Redis loss:** work pauses; durable state is in Postgres. The outbox still holds unpublished events. Query's event
  log can rebuild read models (`POST /api/query/admin/rebuild`).

## 6. Monitoring and alerts

Every log line is JSON with `svc`, `role` and `traceId`. One id follows a request through events and jobs.

| Watch | Alert when |
|---|---|
| `/ops/invariants` per service | any check false (page) |
| DLQ size per queue | > 0 (page during release and result day) |
| Queue wait time (oldest waiting job) | cards > 10 min behind plan; scoring > 30 min |
| Outbox lag (oldest unpublished row) | > 30 s |
| Result lookup p99 and 5xx at the gateway | p99 > 300 ms or any 5xx sustained for 1 min |
| SMS 429 rate, receipt rate per channel | receipts < 95% after the timeout |
| Unreached candidates (both channels unconfirmed) | > 0, listed for the helpdesk |
| Department delivery failures | 5 in a row for one department |
| Postgres connections, replication lag, CPU | > 80% |

Alerts raised by the platform itself (DLQ, corrupt sheet, unreachable candidate, failing department) are collected by the
query service and shown in the admin console (`GET /api/query/admin/alerts`).

## 7. Rough monthly cost

These are list-price estimates in INR for an Indian cloud region, rounded. They are not quotes.

| Item | Normal month | Exam months (release + result) |
|---|---|---|
| Compute: APIs, query, gateways (about 8 vCPU steady) | ₹25,000 | ₹60,000 (burst to about 40 vCPU for a few days) |
| Workers (scaled to zero between events) | ₹2,000 | ₹15,000 |
| Postgres (4 vCPU / 16 GB primary + replica, 500 GB) | ₹45,000 | ₹45,000 |
| Redis (2 nodes, 6 GB) | ₹15,000 | ₹15,000 |
| Object storage (sheets about 200 GB, cards about 90 GB, snapshots) + egress for card downloads | ₹3,000 | ₹8,000 |
| CDN for the static app | ₹1,000 | ₹5,000 |
| SMS (about 1.6 lakh result SMS at about ₹0.15, plus reissues) | — | ₹25,000 |
| WhatsApp (about 7.4 lakh utility messages at about ₹0.12) | — | ₹90,000 |
| **Total** | **about ₹90,000** | **about ₹2,60,000** |

Messaging is the largest cost that varies with the exam. The SMS/WhatsApp split (C1 in the solution document) is the
main lever: all-WhatsApp is about ₹1,10,000 and simpler; more SMS is cheaper but misses the 30-minute promise.
