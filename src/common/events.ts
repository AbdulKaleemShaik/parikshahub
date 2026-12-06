import { z } from 'zod';
import type { ServiceName } from './config';
import { PermanentError } from './errors';

// ---------------------------------------------------------------------------
// Envelope
// ---------------------------------------------------------------------------
// Every event travels in the same envelope. `version` is the shape of `data`.
// While a producer is rolling out a new version it also puts the previous
// shape in `compat`, so consumers that were deployed before the change keep
// working (docs/events.md, "Versioning").

export interface EventEnvelope<T = unknown> {
  id: string;
  type: string;
  version: number;
  occurredAt: string;
  producer: ServiceName;
  traceId?: string;
  data: T;
  compat?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

const applicantV1 = z.object({
  applicantId: z.string().uuid(),
  regNo: z.string(),
  name: z.string(),
  dob: z.string(),
  phone: z.string(),
  districtPrefs: z.array(z.number().int()).length(3),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
  feeWaived: z.boolean(),
  submittedAt: z.string(),
  photoKey: z.string().nullable(),
  photoVersion: z.number().int(),
});

// v2: contact details and accessibility needs are grouped, and `name`
// becomes `fullName`. Breaking for anyone reading v1 field names.
const applicantV2 = z.object({
  applicantId: z.string().uuid(),
  regNo: z.string(),
  fullName: z.string(),
  dob: z.string(),
  contact: z.object({ phone: z.string(), email: z.string().nullable() }),
  districtPrefs: z.array(z.number().int()).length(3),
  accessibility: z.object({ groundFloor: z.boolean(), scribe: z.boolean() }),
  feeWaived: z.boolean(),
  submittedAt: z.string(),
  photoKey: z.string().nullable(),
  photoVersion: z.number().int(),
});

export type ApplicantV1 = z.infer<typeof applicantV1>;
export type ApplicantV2 = z.infer<typeof applicantV2>;

const cardShape = z.object({
  cardId: z.string().uuid(),
  applicantId: z.string().uuid(),
  regNo: z.string(),
  fileKey: z.string(),
  centreCode: z.string(),
  centreName: z.string(),
  district: z.number().int(),
  shift: z.number().int(),
  seatNo: z.number().int(),
  allocationVersion: z.number().int(),
  reissue: z.boolean(),
});
export type IssuedCard = z.infer<typeof cardShape>;

interface EventDef {
  latest: number;
  versions: Record<number, z.ZodTypeAny>;
  // up[n] turns version n into n+1; down[n] turns version n into n-1.
  up?: Record<number, (d: any) => any>;
  down?: Record<number, (d: any) => any>;
}

export const catalog = {
  'applicant.registered': {
    latest: 2 as const,
    versions: { 1: applicantV1, 2: applicantV2 },
    up: {
      1: (d: ApplicantV1): ApplicantV2 => ({
        applicantId: d.applicantId,
        regNo: d.regNo,
        fullName: d.name,
        dob: d.dob,
        contact: { phone: d.phone, email: null },
        districtPrefs: d.districtPrefs,
        accessibility: { groundFloor: d.needsGroundFloor, scribe: d.needsScribe },
        feeWaived: d.feeWaived,
        submittedAt: d.submittedAt,
        photoKey: d.photoKey,
        photoVersion: d.photoVersion,
      }),
    },
    down: {
      2: (d: ApplicantV2): ApplicantV1 => ({
        applicantId: d.applicantId,
        regNo: d.regNo,
        name: d.fullName,
        dob: d.dob,
        phone: d.contact.phone,
        districtPrefs: d.districtPrefs,
        needsGroundFloor: d.accessibility.groundFloor,
        needsScribe: d.accessibility.scribe,
        feeWaived: d.feeWaived,
        submittedAt: d.submittedAt,
        photoKey: d.photoKey,
        photoVersion: d.photoVersion,
      }),
    },
  },
  // Bulk imports (and large test fixtures) announce applicants in batches of
  // up to 1,000 instead of one event each.
  'applicant.registered_batch': {
    latest: 1 as const,
    versions: { 1: z.object({ applicants: z.array(applicantV1).max(1000) }) },
  },
  'applicant.photo_updated': {
    latest: 1 as const,
    versions: {
      1: z.object({ applicantId: z.string().uuid(), photoKey: z.string(), photoVersion: z.number().int() }),
    },
  },
  'payment.fee_paid': {
    latest: 1 as const,
    versions: {
      1: z.object({
        applicantId: z.string().uuid(),
        paymentId: z.string().uuid(),
        amount: z.number().int(),
        paidAt: z.string(),
      }),
    },
  },
  'payment.objection_fee_paid': {
    latest: 1 as const,
    versions: {
      1: z.object({
        objectionId: z.string().uuid(),
        applicantId: z.string().uuid(),
        paymentId: z.string().uuid(),
        amount: z.number().int(),
      }),
    },
  },
  'payment.refund_issued': {
    latest: 1 as const,
    versions: {
      1: z.object({
        refundId: z.string().uuid(),
        paymentId: z.string().uuid(),
        applicantId: z.string().uuid(),
        objectionId: z.string().uuid().nullable(),
        amount: z.number().int(),
        reason: z.string(),
      }),
    },
  },
  // The full allocation is large, so the event carries a pointer to a
  // snapshot in object storage (claim check) plus its checksum.
  'exam.allocation_published': {
    latest: 1 as const,
    versions: {
      1: z.object({
        runId: z.string().uuid(),
        checksum: z.string(),
        count: z.number().int(),
        unallocated: z.number().int(),
        snapshotKey: z.string(),
      }),
    },
  },
  'exam.seat_reallocated': {
    latest: 1 as const,
    versions: {
      1: z.object({
        applicantId: z.string().uuid(),
        regNo: z.string(),
        centreCode: z.string(),
        centreName: z.string(),
        district: z.number().int(),
        shift: z.number().int(),
        seatNo: z.number().int(),
        version: z.number().int(),
        reason: z.string(),
      }),
    },
  },
  'exam.admit_card_run_started': {
    latest: 1 as const,
    versions: { 1: z.object({ runId: z.string().uuid(), total: z.number().int() }) },
  },
  'exam.admit_cards_issued': {
    latest: 1 as const,
    versions: { 1: z.object({ runId: z.string().uuid().nullable(), cards: z.array(cardShape) }) },
  },
  'exam.admit_card_revoked': {
    latest: 1 as const,
    versions: {
      1: z.object({ cardId: z.string().uuid(), applicantId: z.string().uuid(), reason: z.string() }),
    },
  },
  'exam.attendance_recorded': {
    latest: 1 as const,
    versions: {
      1: z.object({
        applicantId: z.string().uuid(),
        regNo: z.string(),
        shift: z.number().int(),
        status: z.enum(['present', 'absent']),
        recordedAt: z.string(),
        centreCode: z.string(),
      }),
    },
  },
  'evaluation.objection_created': {
    latest: 1 as const,
    versions: {
      1: z.object({
        objectionId: z.string().uuid(),
        applicantId: z.string().uuid(),
        amount: z.number().int(),
      }),
    },
  },
  'evaluation.objection_decided': {
    latest: 1 as const,
    versions: {
      1: z.object({
        objectionId: z.string().uuid(),
        applicantId: z.string().uuid(),
        upheld: z.boolean(),
        shift: z.number().int(),
        questionNo: z.number().int(),
        reason: z.string(),
      }),
    },
  },
  'evaluation.result_revision_scheduled': {
    latest: 1 as const,
    versions: {
      1: z.object({
        revisionNo: z.number().int(),
        publishAt: z.string(),
        reason: z.string(),
        snapshotKey: z.string(),
        checksum: z.string(),
        entryCount: z.number().int(),
        normalisationVersion: z.number().int(),
        isCorrection: z.boolean(),
        // Departments whose selection list differs from the previous revision.
        departmentsAffected: z.array(z.string()),
      }),
    },
  },
} satisfies Record<string, EventDef>;

export type EventType = keyof typeof catalog;
// Data shape of the latest version of an event type.
type LatestSchema<T extends EventType> = (typeof catalog)[T] extends { latest: infer L; versions: infer V }
  ? L extends keyof V
    ? V[L]
    : never
  : never;
export type EventData<T extends EventType> = LatestSchema<T> extends z.ZodTypeAny ? z.infer<LatestSchema<T>> : never;

// ---------------------------------------------------------------------------
// Routing: which service consumes which event. The outbox relay fans each
// event out to one queue per subscribing service ("events.<service>").
// ---------------------------------------------------------------------------

export const subscriptions: Record<ServiceName, EventType[]> = {
  applicant: ['payment.fee_paid'],
  payment: ['applicant.registered', 'applicant.registered_batch', 'evaluation.objection_created', 'evaluation.objection_decided'],
  exam: ['applicant.registered', 'applicant.registered_batch', 'applicant.photo_updated', 'payment.fee_paid'],
  evaluation: [
    'applicant.registered',
    'applicant.registered_batch',
    'exam.allocation_published',
    'exam.seat_reallocated',
    'exam.attendance_recorded',
    'payment.objection_fee_paid',
  ],
  query: [
    'applicant.registered',
    'applicant.registered_batch',
    'exam.allocation_published',
    'exam.seat_reallocated',
    'exam.admit_card_run_started',
    'exam.admit_cards_issued',
    'exam.admit_card_revoked',
    'evaluation.result_revision_scheduled',
  ],
  notification: [
    'applicant.registered',
    'applicant.registered_batch',
    'exam.admit_cards_issued',
    'evaluation.objection_decided',
    'evaluation.result_revision_scheduled',
  ],
};

export const eventQueueName = (svc: ServiceName) => `events.${svc}`;

export function subscribersOf(type: string): ServiceName[] {
  return (Object.keys(subscriptions) as ServiceName[]).filter((svc) =>
    (subscriptions[svc] as string[]).includes(type),
  );
}

// ---------------------------------------------------------------------------
// Version handling
// ---------------------------------------------------------------------------

// Version a producer emits. EVENT_VERSIONS="applicant.registered:1" pins an
// older shape, which is how we run an old producer next to a new one.
export function producedVersion(type: EventType): number {
  const pins = (process.env.EVENT_VERSIONS ?? '').split(',').filter(Boolean);
  for (const pin of pins) {
    const [t, v] = pin.split(':');
    if (t === type) return Number(v);
  }
  return catalog[type].latest;
}

function convert(type: EventType, data: unknown, from: number, to: number): unknown {
  const def = catalog[type] as EventDef;
  let current = data;
  let v = from;
  while (v < to) {
    const step = def.up?.[v];
    if (!step) throw new PermanentError(`No upcaster for ${type} v${v}`);
    current = step(current);
    v++;
  }
  while (v > to) {
    const step = def.down?.[v];
    if (!step) throw new PermanentError(`No downcaster for ${type} v${v}`);
    current = step(current);
    v--;
  }
  return current;
}

// Build the payload for a new event, adding the previous version in `compat`
// while consumers may still be on it.
export function buildEventData(type: EventType, latestShapeData: unknown, forceVersion?: number) {
  const def = catalog[type] as EventDef;
  const target = forceVersion ?? producedVersion(type);
  const data = convert(type, latestShapeData, def.latest, target);
  def.versions[target].parse(data);
  const compat: Record<string, unknown> = {};
  if (target > 1 && def.down?.[target]) {
    compat[String(target - 1)] = convert(type, data, target, target - 1);
  }
  return { version: target, data, compat: Object.keys(compat).length ? compat : undefined };
}

// Read an incoming envelope as the version a consumer wants.
// `knownVersions` lets a consumer behave like an older deployment that has
// never heard of newer shapes (used by the versioning scenario).
export function readEvent<T>(
  env: EventEnvelope,
  wantVersion: number,
  knownVersions?: number[],
): T {
  const type = env.type as EventType;
  const def = catalog[type] as EventDef | undefined;
  if (!def) throw new PermanentError(`Unknown event type ${env.type}`);

  const knows = (v: number) => (knownVersions ? knownVersions.includes(v) : v in def.versions);

  if (env.version === wantVersion) {
    return def.versions[wantVersion].parse(env.data) as T;
  }
  if (knows(env.version)) {
    def.versions[env.version].parse(env.data);
    return def.versions[wantVersion].parse(convert(type, env.data, env.version, wantVersion)) as T;
  }
  const fallback = env.compat?.[String(wantVersion)];
  if (fallback !== undefined) {
    return def.versions[wantVersion].parse(fallback) as T;
  }
  throw new PermanentError(
    `Cannot read ${env.type} v${env.version} as v${wantVersion} (no converter, no compat payload)`,
  );
}
