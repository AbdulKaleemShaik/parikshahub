# Events and outgoing messages

Everything the services tell each other goes through the broker as an **event**. Everything we tell the outside world
(recruiting departments, SMS and WhatsApp vendors) is a **webhook or vendor call** made by the notification service.
Both are described here.

Source of truth for the shapes: `src/common/events.ts` (zod schemas, used to validate every event on write and on read).

## Envelope

```json
{
  "id": "3f0d6c1e-…",              // unique; consumers dedupe on it
  "type": "exam.seat_reallocated",
  "version": 1,                    // shape of `data`
  "occurredAt": "2027-02-10T04:31:07.120Z",
  "producer": "exam",
  "traceId": "9b2f…",              // follows the request that caused it, across services
  "data": { … },
  "compat": { "1": { … } }         // only during a version change, see below
}
```

## Delivery

| Guarantee | How |
|---|---|
| Never lost after the producer's commit | Transactional outbox: the event row is written in the same Postgres transaction as the state change. A relay in every service process moves unpublished rows to the broker (`FOR UPDATE SKIP LOCKED`, so several relays can run). |
| At least once | The relay marks a row published only after the broker accepted it. A crash in between republishes; BullMQ job id = event id, so the broker drops the copy. |
| Effectively once per consumer | Each service has an `inbox` table; the event id is inserted **in the same transaction** as the handler's writes. A redelivered event finds its id and is skipped. |
| Fan-out | One queue per subscribing service: `events.<service>`. A slow or dead consumer only delays itself. |
| Order | Not global. Where order matters the data carries a version (seat `version`, `allocationVersion`, `photoVersion`, `revisionNo`) and consumers apply "newest wins" or wait for what they depend on (retry with backoff). |
| Poison events | Retried with exponential backoff (8 attempts); then moved to `<queue>.dlq` and an alert is raised. `POST /api/<svc>/ops/dlq/<queue>/redrive` puts them back after a fix. Events that can never be read (`PermanentError`) go to the DLQ at once. |

Large payloads use a **claim check**: `exam.allocation_published` and `evaluation.result_revision_scheduled` carry a key to a
gzipped JSONL snapshot in object storage and its sha256 checksum, not 9 lakh rows.

## Versioning (scenario 17)

A breaking change gets a new version number. During the rollout:

1. **Consumers first** are taught the new version. A consumer declares the version it reads (`version`) and the versions it can convert from (`knownVersions`); converters (`up`/`down`) live next to the schemas.
2. **Producers** then emit the new version **plus the previous shape in `compat`**. A consumer that has not been redeployed (and does not know v2) reads `compat["1"]`.
3. An old producer still running emits v1; new consumers upcast it.
4. When no v1 consumers are left, the producer stops writing `compat`.

`EVENT_VERSIONS=applicant.registered:1` pins a producer to an older version (rollback without redeploying). A consumer that
gets a version it cannot read and no compat copy fails permanently → DLQ + alert, never a silent misread.

The live example: `applicant.registered` v2 grouped contact and accessibility fields and renamed `name` → `fullName`.
`exam`, `evaluation`, `payment` and `query` read v2; `notification` is deliberately left on v1 and reads the compat copy.

## Catalog

| Event | v | Producer | Consumers | Data |
|---|---|---|---|---|
| `applicant.registered` | 2 (1) | applicant | payment, exam, evaluation, query, notification (v1) | v2: `applicantId, regNo, fullName, dob, contact{phone,email}, districtPrefs[3], accessibility{groundFloor,scribe}, feeWaived, submittedAt, photoKey, photoVersion`. v1: same with `name, phone, needsGroundFloor, needsScribe` flat. |
| `applicant.registered_batch` | 1 | applicant | as above | `applicants[]` (v1 shape, ≤1000): bulk imports and fixtures |
| `applicant.photo_updated` | 1 | applicant | exam | `applicantId, photoKey, photoVersion` |
| `payment.fee_paid` | 1 | payment | applicant, exam | `applicantId, paymentId, amount, paidAt` |
| `payment.objection_fee_paid` | 1 | payment | evaluation | `objectionId, applicantId, paymentId, amount` |
| `payment.refund_issued` | 1 | payment | — (audit) | `refundId, paymentId, applicantId, objectionId?, amount, reason` |
| `exam.allocation_published` | 1 | exam | evaluation, query | `runId, checksum, count, unallocated, snapshotKey` (claim check) |
| `exam.seat_reallocated` | 1 | exam | evaluation, query | `applicantId, regNo, centreCode, centreName, district, shift, seatNo, version, reason` |
| `exam.admit_card_run_started` | 1 | exam | query | `runId, total` |
| `exam.admit_cards_issued` | 1 | exam | query, notification | `runId?, cards[]{cardId, applicantId, regNo, fileKey, centre…, shift, seatNo, allocationVersion, reissue}` |
| `exam.admit_card_revoked` | 1 | exam | query | `cardId, applicantId, reason` |
| `exam.attendance_recorded` | 1 | exam | evaluation | `applicantId, regNo, shift, status(present/absent), recordedAt, centreCode` (newest `recordedAt` wins) |
| `evaluation.objection_created` | 1 | evaluation | payment | `objectionId, applicantId, amount` |
| `evaluation.objection_decided` | 1 | evaluation | payment, notification | `objectionId, applicantId, upheld, shift, questionNo, reason` |
| `evaluation.result_revision_scheduled` | 1 | evaluation | query, notification | `revisionNo, publishAt, reason, snapshotKey, checksum, entryCount, normalisationVersion, isCorrection, departmentsAffected[]` |

A result revision is **staged** before its minute: read models and notifications have it, but nothing shows and nothing
is sent until `publishAt` by the system clock.

## Work queues (not events)

| Queue | Worker kind | Job |
|---|---|---|
| `payment-refunds` | payment `refunds` | one refund (gateway idempotency key = refund id) |
| `payment-reconcile` | payment `reconciler` | every 15 s: ask the gateway about open orders |
| `exam-allocation` | exam `allocation` | one allocation run |
| `exam-admit-cards` | exam `admit-cards` | a chunk of ≤200 cards (single reissues use priority 1, bulk 10) |
| `eval-omr` | evaluation `omr` | read one uploaded sheet |
| `eval-scoring` | evaluation `scoring` | score a chunk of 1000 sheets against one key |
| `eval-results` | evaluation `results` | prepare a result revision |
| `notify-sms` | notification `sms` | ≤100 messages; queue-wide limit of one job per second (= vendor's 100/s) |
| `notify-whatsapp` | notification `whatsapp` | ≤100 messages |

## Department webhook (outgoing)

`POST {department endpoint}` (simulated at `/departments/{code}/hook`), JSON body:

```json
{
  "eventId": "5b1c…",                     // stable across retries: dedupe on it
  "type": "selection.published",          // or "selection.corrected"
  "revisionNo": 2,
  "publishedAt": "2027-04-01T05:30:00.000Z",
  "reason": "Correction: shift 2 normalisation used a wrong mean",
  "department": "D03",
  "selected": [{ "regNo": "SSRB260004211", "rank": 3, "normalised": 122.17 }],
  "added": ["SSRB260001777"],             // corrections only, against the previous revision
  "removed": ["SSRB260000912"]
}
```

Headers: `X-Event-Id`, `X-Revision`, `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
Each department has its own secret (derived from the board's master secret and the department code).
To verify: recompute the HMAC over the raw body with the timestamp from the header, compare in constant time, reject if
`t` is older than 7 days (deliveries can be that late after an outage). `src/common/signing.ts` is a reference implementation.

- Sent at the publication minute, never before.
- **In order per department**: revision n+1 is not sent until revision n was accepted.
- Any non-2xx or timeout (10 s) is retried with backoff 30 s, 1 min, 2 min … capped at 1 h, for as long as it takes. An
  alert is raised after 5 failures. A department down for a day gets everything, in order, when it comes back (scenario 14).
- Departments can also pull: `GET /api/query/departments/me/selection` (department login).

## SMS and WhatsApp vendors (outgoing)

`POST {vendor}/send` `{ to, text, ref, receiptUrl }`. `ref` is our message id: the vendor dedupes on it.
Receipts come back to `POST /api/notification/vendors/{sms|whatsapp}/receipt` `{ ref, status }` with the vendor's token.

- Each message is sent **at most once per channel**: it is marked `sending` before the vendor call and never re-sent on
  that channel, even if the outcome is unknown.
- No receipt within the timeout (SMS 10 min, WhatsApp 1 h) → one attempt on the other channel. Unconfirmed on both → the
  candidate is listed for the helpdesk and an alert is raised.
- SMS is paced to the vendor's 100 messages per second; a 429 pauses the queue and returns the message untouched.
