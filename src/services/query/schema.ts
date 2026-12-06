import { sql } from 'drizzle-orm';
import { bigserial, boolean, date, doublePrecision, index, integer, jsonb, pgSchema, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { inboxTable, outboxTable } from '../../common/db';

// Read models. Everything here is derived from events and can be thrown away
// and rebuilt from event_log (POST /api/query/admin/rebuild). This service
// never calls another service, so it keeps answering when they are down.
export const querySchema = pgSchema('query');

// Every event this service has consumed, in arrival order: its history.
export const eventLog = querySchema.table('event_log', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  eventId: uuid('event_id').notNull().unique(),
  type: text('type').notNull(),
  envelope: jsonb('envelope').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

export const candidates = querySchema.table('candidates', {
  applicantId: uuid('applicant_id').primaryKey(),
  regNo: text('reg_no').notNull().unique(),
  name: text('name').notNull(),
  dob: date('dob', { mode: 'string' }).notNull(),
});

// Where is my admit card?
export const admitView = querySchema.table('admit_view', {
  applicantId: uuid('applicant_id').primaryKey(),
  regNo: text('reg_no').notNull(),
  centreCode: text('centre_code'),
  centreName: text('centre_name'),
  district: integer('district'),
  shift: integer('shift'),
  seatNo: integer('seat_no'),
  allocationVersion: integer('allocation_version').notNull().default(0),
  // none | queued | ready | replaced (old card revoked, new one on its way)
  cardStatus: text('card_status').notNull().default('none'),
  cardId: uuid('card_id'),
  fileKey: text('file_key'),
  runId: uuid('run_id'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// QR verification: one row per card ever issued, valid or not.
export const cardRegistry = querySchema.table('card_registry', {
  cardId: uuid('card_id').primaryKey(),
  applicantId: uuid('applicant_id').notNull(),
  regNo: text('reg_no').notNull(),
  centreCode: text('centre_code').notNull(),
  centreName: text('centre_name').notNull(),
  shift: integer('shift').notNull(),
  status: text('status').notNull(), // valid | revoked
  reason: text('reason'),
  issuedAt: timestamp('issued_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

export const cardRuns = querySchema.table('card_runs', {
  runId: uuid('run_id').primaryKey(),
  total: integer('total').notNull(),
  issued: integer('issued').notNull().default(0),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
});

export const revisions = querySchema.table('revisions', {
  revisionNo: integer('revision_no').primaryKey(),
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
  reason: text('reason').notNull(),
  isCorrection: boolean('is_correction').notNull(),
  checksum: text('checksum').notNull(),
  entryCount: integer('entry_count').notNull(),
  normalisationVersion: integer('normalisation_version').notNull(),
  departmentsAffected: jsonb('departments_affected').$type<string[]>().notNull(),
  header: jsonb('header').notNull(),
  stagedAt: timestamp('staged_at', { withTimezone: true }).notNull().defaultNow(),
});

// Staged ahead of the publication minute; served only once it has passed.
export const results = querySchema.table(
  'results',
  {
    revisionNo: integer('revision_no').notNull(),
    applicantId: uuid('applicant_id').notNull(),
    regNo: text('reg_no').notNull(),
    rank: integer('rank').notNull(),
    normalised: doublePrecision('normalised').notNull(),
    selected: boolean('selected').notNull(),
    departmentCode: text('department_code'),
    entry: jsonb('entry').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.revisionNo, t.applicantId] }),
    index().on(t.revisionNo, t.regNo),
    index().on(t.revisionNo, t.departmentCode).where(sql`selected`),
    index().on(t.revisionNo, t.rank),
    index().on(t.applicantId),
  ],
);

export const outbox = outboxTable(querySchema);
export const inbox = inboxTable(querySchema);
