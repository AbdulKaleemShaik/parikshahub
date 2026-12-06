import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  date,
  foreignKey,
  index,
  integer,
  pgSchema,
  primaryKey,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { inboxTable, outboxTable } from '../../common/db';

export const examSchema = pgSchema('exam');

// Local copy of applicants, built from applicant/payment events.
export const candidates = examSchema.table(
  'candidates',
  {
    applicantId: uuid('applicant_id').primaryKey(),
    regNo: text('reg_no').notNull(),
    name: text('name').notNull(),
    dob: date('dob', { mode: 'string' }).notNull(),
    districtPrefs: integer('district_prefs').array().notNull(),
    needsGroundFloor: boolean('needs_ground_floor').notNull(),
    needsScribe: boolean('needs_scribe').notNull(),
    feeWaived: boolean('fee_waived').notNull(),
    feePaid: boolean('fee_paid').notNull().default(false),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull(),
    photoKey: text('photo_key'),
    photoVersion: integer('photo_version').notNull().default(0),
  },
  (t) => [index().on(t.regNo)],
);

export const centres = examSchema.table('centres', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  district: integer('district').notNull(),
  address: text('address').notNull(),
  status: text('status').notNull().default('active'), // active | cancelled
  cancelReason: text('cancel_reason'),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
});

// One row per physical seat per shift. Allocations point at a seat row, so
// the database itself makes over-filling impossible (invariant 2).
export const seats = examSchema.table(
  'seats',
  {
    centreId: integer('centre_id').notNull().references(() => centres.id),
    shift: integer('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    groundFloor: boolean('ground_floor').notNull(),
  },
  (t) => [primaryKey({ columns: [t.centreId, t.shift, t.seatNo] })],
);

export const allocationRuns = examSchema.table('allocation_runs', {
  id: uuid('id').primaryKey(),
  // queued | running | completed | identical | rejected
  status: text('status').notNull(),
  force: boolean('force').notNull().default(false),
  checksum: text('checksum'),
  inputChecksum: text('input_checksum'),
  candidateCount: integer('candidate_count'),
  allocated: integer('allocated'),
  unallocated: integer('unallocated'),
  snapshotKey: text('snapshot_key'),
  note: text('note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});

// Primary key on applicant: one seat per candidate (invariant 3).
// Unique seat + FK to seats: no seat used twice, no seat that does not exist.
export const allocations = examSchema.table(
  'allocations',
  {
    applicantId: uuid('applicant_id').primaryKey(),
    centreId: integer('centre_id').notNull(),
    shift: integer('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    version: integer('version').notNull(),
    runId: uuid('run_id').notNull(),
    outsidePreference: boolean('outside_preference').notNull().default(false),
    reason: text('reason').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('one_candidate_per_seat').on(t.centreId, t.shift, t.seatNo),
    foreignKey({ columns: [t.centreId, t.shift, t.seatNo], foreignColumns: [seats.centreId, seats.shift, seats.seatNo] }),
  ],
);

export const allocationHistory = examSchema.table('allocation_history', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  applicantId: uuid('applicant_id').notNull(),
  version: integer('version').notNull(),
  centreId: integer('centre_id'),
  shift: integer('shift'),
  seatNo: integer('seat_no'),
  reason: text('reason').notNull(),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
});

// Candidates we could not seat (no capacity left anywhere). Raised as an alert.
export const unplaced = examSchema.table('unplaced', {
  applicantId: uuid('applicant_id').primaryKey(),
  reason: text('reason').notNull(),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
});

export const cardRuns = examSchema.table('card_runs', {
  id: uuid('id').primaryKey(),
  total: integer('total').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// queued -> ready, or -> revoked. A card is for one allocation version and
// one photo version; any change makes a new card and revokes the old one.
export const admitCards = examSchema.table(
  'admit_cards',
  {
    id: uuid('id').primaryKey(),
    applicantId: uuid('applicant_id').notNull(),
    allocationVersion: integer('allocation_version').notNull(),
    photoVersion: integer('photo_version').notNull(),
    status: text('status').notNull(),
    reissue: boolean('reissue').notNull().default(false),
    runId: uuid('run_id'),
    fileKey: text('file_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    issuedAt: timestamp('issued_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokeReason: text('revoke_reason'),
  },
  (t) => [
    unique('one_card_per_version').on(t.applicantId, t.allocationVersion, t.photoVersion),
    uniqueIndex('one_live_card').on(t.applicantId).where(sql`status in ('queued', 'ready')`),
    index().on(t.status, t.createdAt),
    index().on(t.runId),
  ],
);

// Last write wins by the time the centre recorded it, not when it reached us.
export const attendance = examSchema.table(
  'attendance',
  {
    applicantId: uuid('applicant_id').notNull(),
    shift: integer('shift').notNull(),
    status: text('status').notNull(), // present | absent
    centreCode: text('centre_code').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.applicantId, t.shift] })],
);

export const outbox = outboxTable(examSchema);
export const inbox = inboxTable(examSchema);
