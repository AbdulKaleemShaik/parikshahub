# ParikshaHub: solution

ParikshaHub runs the Saptagiri recruitment exam from application to final selection. The platform has six services that own
their data and talk through events. Workers do the bulk work, simulators stand in for the outside world, and a React app
serves each role. This document covers what we decided and why.

Contents:
1. [Requirements we derived](#1-requirements-we-derived)
2. [Conflicts and open questions](#2-conflicts-and-open-questions-and-what-we-decided)
3. [Architecture](#3-architecture)
4. [Service and worker boundaries](#4-service-and-worker-boundaries)
5. [Decision records](#5-decision-records)
6. [How each invariant is kept](#6-how-each-invariant-is-kept)
7. [Scenarios: status](#7-scenarios-status)
8. [Known bugs and limitations](#8-known-bugs-and-limitations)
9. [Use of AI](#9-use-of-ai)

---

## 1. Requirements we derived

From the brief, the interviews and last year's failures (each failure becomes a requirement):

| # | Requirement | Comes from |
|---|---|---|
| R1 | A fee is counted once per applicant even if the gateway times out, calls back twice, or the callback and the status query disagree. A second capture is refunded automatically. | Finance; "charged twice" |
| R2 | An objection costs Rs 100 per question. It is refunded exactly once if upheld, decided automatically when the final key is published. | Finance, experts |
| R3 | Seats are allocated by district preference, then application time. Accessibility comes first, and the result is deterministic. A centre or shift is never overfilled. | Controller; "two centres overfilled" |
| R4 | A cancelled centre moves only its own candidates, into free seats, keeping shift and district where possible. Their cards are reissued, old cards stop verifying, and each moved candidate gets one SMS. | Controller |
| R5 | An admit card is regenerated whenever its seat or photo changes, ahead of bulk work. Nobody is shown a stale card. | "Old photo on admit cards" |
| R6 | Admit card status is always visible ("queued, 41% of the run done", "ready", "replaced"). | Helpdesk, scenario 6 |
| R7 | Sheet uploads are resumable and idempotent per sheet. Duplicates are detected by content hash, a different image for a sheet already received is refused and raised as an alert (the first is kept); only a sheet whose first image was corrupt can be replaced by a re-scan. | Scanning agency |
| R8 | Unreadable sheets go to a review queue, and a corrupt image raises an alert without blocking anything. | Scanning agency |
| R9 | Keys and normalisation are versioned data. Every mark records the sheet, key version and normalisation version. A result uses final keys only, for all three shifts, or it is not published. | "Key applied to two shifts of three" |
| R10 | Results appear at the announced minute for everyone, served from a read model that does not depend on scoring. | Chairman; "site down 3 hours" |
| R11 | A correction is a new numbered revision with a reason. Candidates see what changed and why, and affected departments are told even if they were down. | Chairman, departments |
| R12 | Every candidate is told their result on at least one channel, never twice on the same channel. | IT cell; "SMS 3 times / never" |
| R13 | Candidates see only their own data. The public QR check shows validity, registration number, centre and shift: no name, photo or answers. | Invariant 10 |
| R14 | The helpdesk can answer "where is my card" and "why did my marks change" from one screen. | Helpdesk |
| R15 | Time is injectable (publication minute, receipt timeouts, retries), and every action is traceable by one id. | Brief, architecture |

## 2. Conflicts and open questions, and what we decided

**C1. "9 lakh notifications within 30 minutes" vs "SMS vendor accepts 100 a second".**
100/s × 1,800 s = 1.8 lakh. Even a perfect SMS run would take 2.5 hours.
*Decided:* the result goes live on the web for everyone at the minute; notifications are a pointer to it. Candidates are
split by merit rank: the first 90% of what SMS can carry in the window (about 1.6 lakh) go by SMS, the rest by WhatsApp.
WhatsApp is costlier but has no such limit. Anyone without a receipt in time (SMS 10 min, WhatsApp 1 h) gets one attempt on
the other channel. This is a cost decision for the board: all-WhatsApp is simpler and faster; all-SMS misses the 30-minute
promise. `RESULT_NOTIFY_WINDOW_SEC` and `SMS_RATE_PER_SECOND` make the split configurable.

**C2. "A published result must never be wrong" vs "if we ever have to correct one".**
Both are kept by never editing a published result. A correction is a new revision, numbered, with a reason, staged and
published at its own minute. Candidates see their history (before/after), and departments receive a diff (`added`/`removed`).

**C3. "Running allocation again gives the same result" vs "a centre cancels three days before".**
A full re-run after a cancellation would legitimately move other people, since free seats change. Re-running is for
identical inputs; a cancellation uses a separate, minimal reallocation into free seats only. After admit cards are
released, a plain re-run is refused (`identical` if nothing changed, `rejected` otherwise) unless forced, because it would
invalidate cards.

**C4. Accessibility vs fairness by application time.**
Candidates who need a ground-floor seat (disability or scribe) are placed first, on ground-floor seats only, in application
order. Others fill upper floors first so ground-floor seats last. *Open:* the brief does not say whether a scribe takes a
seat. We assume the scribe sits beside the candidate and does not use a numbered seat.

**C5. Gateway callback vs status query disagree.**
"Captured" from either source is final, so it is monotonic. "Failed" is believed only from a status query, never a callback.
An order whose create call timed out is found later by our own reference (merchantRef = payment id), by callback or by the
reconciler. Two captured orders for one fee: the second becomes `duplicate_captured` and is refunded once (refund id =
gateway idempotency key).

**C6. Scenario 8: "scoring does not wait for review unless it must".**
Scoring itself never waits: sheets are scored as they arrive, against whatever key exists. What must wait is
**publication**. The gate refuses while any sheet is unread, in review or corrupt, while any present candidate has no
scored sheet, or while any sheet is not scored against the final key. Reason: invariant 6 ("every sheet scored against the
final key") cannot hold otherwise, and an unread sheet could belong to a top-ranked candidate.

**C7. Merit ties.**
The brief stops at "fewer wrong answers, then earlier date of birth". Two candidates can still tie, so we add registration
number as a final tie-break. Every rank is then strict and the merit list deterministic. The board should confirm this.

**C8. Which department gets which candidate?**
Unknown: no categories, reservations or candidate preferences for posts are given. We assumed a fixed roster of 40
departments and their posts (`TOTAL_POSTS`, default 3,200), filled round-robin in merit order. This is the largest open
question; the selection step is a pure function (`buildMerit`) so the real rule can replace it.

**C9. Marks arithmetic.**
+1 / −0.25 accumulate floating-point error. We store integer quarter-marks (+4 / −1 / 0), so totals, means and variances
are exact. *Decisions not in the brief:* two bubbles filled counts as wrong. A dropped question gives +1 to everyone,
including blanks. Normalisation uses the **population** standard deviation. A shift whose SD is 0 gets the overall mean.
Rounding is half away from zero.

**C10. Late, out-of-order attendance.**
The newest `recordedAt` wins and older records are ignored. A sheet for a candidate marked absent is flagged, not scored.
If a later "present" record overrides the absence, the flag is lifted and the sheet is scored.

**C11. Result lookup by registration number + date of birth vs privacy.**
A date of birth is guessable. The gateway rate-limits lookups per IP (10/s, burst 20). Wrong date of birth and unknown
registration number give the same 404.

**C12. "QR code that anyone can check" vs invariant 10.**
The check shows valid/invalid, the reason if replaced, the registration number, centre and shift. It shows no name and no photo.

**C13. Fee waiver eligibility.**
The category is self-declared at application. Document verification is out of scope.

## 3. Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[Candidates] --- W[React app]
    O[Board staff, hubs, departments] --- W
  end
  W --> G[nginx gateway<br/>static + /api routing<br/>rate limit on lookups]
  G --> A[applicant]
  G --> P[payment]
  G --> E[exam]
  G --> V[evaluation]
  G --> QR[query-read x2]
  G --> N[notification]

  subgraph Broker[BullMQ on Redis]
    EQ[[events.&lt;service&gt; queues]]
    WQ[[work queues + .dlq]]
  end

  A & P & E & V & N -- outbox relay --> EQ
  EQ --> P & E & V & N & Q[query-api<br/>projections]
  E -. jobs .-> WQ
  V -. jobs .-> WQ
  P -. jobs .-> WQ
  N -. jobs .-> WQ
  WQ --> WK[workers: allocation, admit-cards x2, omr x2,<br/>scoring x2, results, refunds, reconciler, sms, whatsapp]

  A & P & E & V & Q & N --- PG[(Postgres<br/>one schema per service)]
  E & V & A --- S3[(S3: photos, admit cards,<br/>sheet images, snapshots)]
  QR --- PG
  QR --- R[(Redis cache)]

  P <--> GW[gateway simulator]
  N --> SMS[SMS simulator] & WA[WhatsApp simulator] & D[department simulator]
  H[hub simulator] --> G
```

A request is traced by an `x-trace-id` (created at the edge if absent). It is carried into the outbox row, the event
envelope and every job, and logged by every service, so `docker compose logs | grep <traceId>` follows one action through
the system.

## 4. Service and worker boundaries

| Service | Owns (schema) | Why it is separate |
|---|---|---|
| **applicant** | applications, logins, photos | Peak write load at application time; holds most personal data, so it is kept narrow. |
| **payment** | payments, refunds, gateway callbacks, objection fee refs | Money rules change for different reasons and need their own audit trail. Talks to the gateway, a failure source we isolate. |
| **exam** | centres, seats, allocation runs and history, admit cards, attendance | Seats and cards are one consistency boundary: a card must match a seat (invariant 8). |
| **evaluation** | batches, sheets, answer keys, scores, normalisation runs, result revisions, objections | Marks, keys and their versions must change together (invariants 4–7). |
| **query** | read models: admit-card view, card registry for QR, results per revision, event log | Takes the result-day and card-download traffic, and must stay up when the services behind it are down (scenario 12). Rebuildable from its event log. |
| **notification** | contacts, messages per channel, department deliveries | Vendor rate limits, receipts and fallback are a world of their own; failures here must never touch marks. |

`query-api` (one instance) applies events in order; `query-read` (scaled replicas, `API_ONLY=1`) only serves.

Workers are the same image with `ROLE=worker:<kind>`. Each kind scales on its own (`--scale eval-scoring=4`):

| Kind | Why a worker |
|---|---|
| exam `allocation` | Minutes of CPU and a large write; must not block the API. |
| exam `admit-cards` | 9 lakh PDFs. Chunked jobs, priorities (reissues jump ahead), resumable after a kill. |
| evaluation `omr` | One job per uploaded sheet. A corrupt sheet fails alone. |
| evaluation `scoring` | Re-scoring 3 lakh sheets per shift in 1,000-sheet chunks. A crash loses one chunk, which is redone. |
| evaluation `results` | Merit and snapshot for a revision, single-flight. |
| payment `refunds`, `reconciler` | Gateway calls with retries; reconciliation on a schedule. |
| notification `sms`, `whatsapp` | Vendor pacing (SMS limiter 100/s) and fallback. |

No service reads another's tables. The only shared stores are infrastructure (Postgres server, Redis, S3), each with
per-service schemas or key prefixes.

## 5. Decision records

**DR1. Broker: BullMQ on Redis.**
*Context:* we need priorities (scenario 5), per-job exponential retry, rate limiting to a vendor (100 SMS/s), delayed jobs,
recovery of a killed worker's job, and job-id dedupe. Redis is already required.
*Decision:* BullMQ for both events (one queue per subscribing service) and work queues. Dead-letter queues and redrive are
built on top.
*Alternatives:* RabbitMQ (fine, but another stateful component for no feature we lack), Kafka (an ordered log, but no
per-message priority, delay or retry, and heavy to run). *Consequence:* Redis is not a durable log, so durability lives in
Postgres: the outbox keeps every event, and the query service keeps an event log it can replay. Redis runs with AOF and
`noeviction`.

**DR2. Transactional outbox + inbox.**
State and the events it announces are written in one Postgres transaction; a relay publishes afterwards. Consumers record
the event id in the same transaction as their effect. A crash anywhere gives at-least-once delivery and exactly-once effect.

**DR3. Integer quarter-marks and order-independent checksums.**
Exact arithmetic lets a deleted merit list be rebuilt bit-for-bit and verified against the published sha256 (scenario 18).

**DR4. Allocation as a pure function.**
`allocate(candidates, seats)` has no I/O. It sorts its inputs, so row order cannot change the answer, and it runs at 9 lakh
in 1.3 s in memory (unit test). The database then enforces the invariants again: primary key on applicant (one seat),
unique seat and foreign key to `seats` (no overfill, no phantom seat).

**DR5. Claim checks for bulk events.**
An allocation or a result revision is a gzipped JSONL snapshot in S3, referenced by key and checksum, instead of 9 lakh
events.

**DR6. Staged publication.**
A revision is prepared and pushed to the read model and to notification ahead of time, with `publishAt`. Visibility is a
comparison with the clock on every request. Nothing "flips", so there is no moment where some candidates see it and others
do not.

**DR7. At-most-once per channel for messages.**
A message is claimed (`queued → sending`) before the vendor call and is never retried on the same channel. Ambiguity is
resolved by the receipt timeout and the other channel, never by a resend. Duplicates are therefore impossible by
construction, and a unique (dedupe key, channel) index backs it up.

**DR8. Injectable clock.**
All business time comes from `clock.now()`: real time plus an offset in Redis, shared by every process. Tests move it;
production never does (`ALLOW_TEST_ENDPOINTS=false`).

**DR9. One image, many roles.**
Every backend process is the same image. `SERVICE`/`ROLE` choose what it runs. `SERVICE=all ROLE=all` runs the whole platform
in one process for small machines; that is how the one-container demo image runs.

**DR10. SeaweedFS as the S3 store.**
Any S3-compatible store would do (the code uses the AWS SDK with a configurable endpoint). SeaweedFS runs as one small
container with a static S3 config, and needs no setup step. Files are streamed through the API (with authorisation), never
by public presigned URLs, so the object store is never exposed.

## 6. How each invariant is kept

Each service exposes its checks at `GET /api/<svc>/ops/invariants`. The scenario runner calls them after every scenario,
together with ground truth from the simulators (gateway ledger, vendor duplicates).

| Invariant | Mechanism | Checked by |
|---|---|---|
| 1 fee once, refund once | partial unique index (one live exam-fee payment per applicant); row locks over sibling payments; captured is monotonic; refund unique per payment; gateway idempotency key | `I1.*`, gateway ledger |
| 2 no overfill | unique (centre, shift, seat) + FK to seats; seats of cancelled centres excluded | `I2.capacity`, `I2.cancelled_empty`, `I2.accessibility`, property tests |
| 3 one seat, deterministic | PK on applicant; pure, sorted allocation; checksum compared on re-run | `I3.one_seat`, property tests |
| 4 no sheet lost or scored twice | sheet id + sha256; partial unique "one read sheet per candidate per shift"; score PK (sheet, key) | `I4.*`, live random-sequence test |
| 5 traceable marks | every score row has sheet id, image key, key id/version; marks carry normalisation version | `I5.traceable` |
| 6 final key only, nobody early | publication gate; visibility by `publishAt` vs clock on each request | `I6.*`, scenario 12 |
| 7 no silent change | append-only numbered revisions with reason; checksum per revision; read model verified against it | `I7.*` |
| 8 replaced = invalid everywhere | partial unique "one live card"; revoke event updates the QR registry | `I8.*` |
| 9 at least one channel, never twice | at-most-once per channel; fallback; unique index | `I9.*`, vendor stats |
| 10 privacy | candidate endpoints take identity only from the token; no endpoint takes another candidate's id; QR check returns no name/photo | `tests/scenarios/privacy.test.ts` |

## 7. Scenarios: status

All 18 are automated (`scenarios/list.ts`), run by `npm run scenario` and by `tests/scenarios/scenarios.test.ts`. Every run
then checks every invariant. Latest run: **18/18 pass** in the full Docker topology at the `small` scale (1,500 candidates), seed 42, with real worker kills in 4 and 11; also 18/18 at `tiny` in single-process mode.

| # | Scenario | Status | Notes |
|---|---|---|---|
| 1 | Gateway timeout, duplicate and 1-hour-late callback | ✅ | Clock moved one hour; late callback is `already_applied` |
| 2 | Allocation, no overfill, identical re-run | ✅ | 9 lakh in the unit test (1.3 s in memory); runner uses smaller scales |
| 3 | Centre cancelled 3 days before | ✅ | Nobody else moves; old cards INVALID in QR; one SMS each |
| 4 | Card generation, worker killed halfway | ✅ | The card worker really exits (`process.exit`) mid-job; Docker restarts it and the stalled job is picked up again. No gaps, no duplicates. In single-process mode the kill is skipped (`NO_CHAOS=1`). |
| 5 | Photo change jumps the bulk run | ✅ | Reissue ready while ~100 bulk cards still queued |
| 6 | Card status lookups during generation | ✅ | 2,000 lookups, 0 errors |
| 7 | Upload breaks and resumes; batch uploaded twice | ✅ | Resume skips what the platform has; second batch all duplicates |
| 8 | Unreadable sheets → review; gate decides | ✅ | See C6 |
| 9 | Objections paid, upheld refunded once | ✅ | With duplicate gateway callbacks switched on |
| 10 | 3 answers changed, 1 dropped; explanations | ✅ | `keyChanges` per candidate |
| 11 | Scoring worker crash mid re-score | ✅ | Same mechanism: a scoring worker exits mid-chunk; the chunk is redone, and the score primary key (sheet, key) makes the redo harmless |
| 12 | Live at the minute; lookups with scoring down | ✅ | One second early → 404, at the minute → 200. Scoring-down check: stop the evaluation containers and run the load test (docs/operations.md). |
| 13 | SMS drops 2%; reached by WhatsApp; no duplicates | ✅ | |
| 14 | Wrong normalisation corrected; department down a day | ✅ | D03 receives revision 1 then 2, in order |
| 15 | Late, out-of-order attendance; absent sheet flagged | ✅ | |
| 16 | Corrupt sheet doesn't block; alert | ✅ | Re-scan fixes it |
| 17 | Event v1/v2 side by side | ✅ | Old producer (v1) + new producer (v2) + old consumer |
| 18 | Merit list deleted and rebuilt | ✅ | Checksum matches; read model also replayed |

Property tests: `tests/unit/allocation.property.test.ts` checks invariants 2 and 3 over 300 random histories of
applications, allocation runs and cancellations. `tests/scenarios/random-sequence.test.ts` checks invariants 2–4 over
random sequences of real API calls against the running stack: duplicate uploads, re-scans, corrupt images, broken
connections, out-of-order attendance, cancellations and re-runs.

## 8. Known bugs and limitations

- **Scale of the automated scenarios.** Scenarios run at hundreds to a few thousand candidates so the suite finishes in
  minutes. The 9-lakh claims rest on the in-memory allocation test and on extrapolation (docs/operations.md), not on an
  end-to-end 9-lakh run.
- **Admit card PDFs** are generated by pdfkit in-process; at 9 lakh this is CPU-bound (see operations for the numbers and
  the scaling plan).
- **OMR is simulated.** Sheets are SVG with bubble opacities; the reader thresholds them. A real reader would replace
  `readSheet` and keep everything around it.
- **Selection rule** (C8) is a placeholder for the board's real rules.
- **Redis is a single point of failure** for queues and the clock. Durable state is in Postgres and can be replayed, but
  while Redis is down, work stops (no data is lost).
- **No real authentication hardening:** no OTP, password reset or lockout. JWTs are HS256 with a single secret.
- **Chaos in single-process mode** is skipped, since killing the process kills everything.
- The **department pull feed** returns the latest published revision only; older revisions come by push.

## 9. Use of AI

AI was used throughout, as the brief expects, and every piece was checked before it stayed:

- **Where:** scaffolding of the services and the shared outbox/inbox/queue code; the first drafts of the allocation,
  scoring and normalisation functions; the simulators; the React pages; drafts of these documents.
- **How it was checked:**
  - Each rule in the brief has a test written against the brief, not against the code. The marking scheme, normalisation
    formula, tie-breaks, ground-floor rule and same-result re-run are all in `tests/unit`.
  - The scenario runner checks every invariant through the services' own checks **and** through the simulators' ground
    truth (money at the gateway, messages at the vendors), so a bug cannot hide behind a check written by the same hand.
  - Property tests with random action sequences found things hand-written cases did not.
  - Running the scenarios found real bugs in generated code, all fixed:
    - a callback could not be matched when the create-order call had timed out;
    - array parameters were mis-bound in raw SQL;
    - a test reset wiped the reconciler's schedule;
    - the explanation of a dropped question was wrong.
  - Everything was read line by line; anything that could not be explained was rewritten or removed.
