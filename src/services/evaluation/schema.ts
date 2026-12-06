import { sql } from 'drizzle-orm';
import {
  boolean,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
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

export const evaluationSchema = pgSchema('evaluation');

// What this service knows about candidates (from applicant and exam events):
// no names, no contact details.
export const candidates = evaluationSchema.table('candidates', {
  applicantId: uuid('applicant_id').primaryKey(),
  regNo: text('reg_no').notNull().unique(),
  dob: date('dob', { mode: 'string' }).notNull(),
  shift: integer('shift'),
  centreCode: text('centre_code'),
  allocationVersion: integer('allocation_version').notNull().default(0),
});

export const attendance = evaluationSchema.table(
  'attendance',
  {
    applicantId: uuid('applicant_id').notNull(),
    shift: integer('shift').notNull(),
    status: text('status').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.applicantId, t.shift] })],
);

export const batches = evaluationSchema.table(
  'batches',
  {
    id: uuid('id').primaryKey(),
    hubId: text('hub_id').notNull(),
    batchRef: text('batch_ref').notNull(),
    declaredCount: integer('declared_count').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.hubId, t.batchRef)],
);

// One row per physical answer sheet, keyed by its printed barcode. Uploading
// the same sheet again finds this row and changes nothing (invariant 4).
//   received -> read | needs_review | corrupt | unmatched
//   needs_review -> read (by a person)
//   read <-> flagged_absent (attendance says absent)
export const sheets = evaluationSchema.table(
  'sheets',
  {
    id: text('id').primaryKey(),
    batchId: uuid('batch_id').notNull(),
    hubId: text('hub_id').notNull(),
    sha256: text('sha256').notNull(),
    imageKey: text('image_key').notNull(),
    status: text('status').notNull(),
    issue: text('issue'),
    regNo: text('reg_no'),
    applicantId: uuid('applicant_id'),
    shift: integer('shift'),
    answers: jsonb('answers').$type<(string | null)[]>(),
    source: text('source'), // machine | manual
    uploadCount: integer('upload_count').notNull().default(1),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp('read_at', { withTimezone: true }),
    reviewedBy: text('reviewed_by'),
    claimedBy: text('claimed_by'),
    claimedUntil: timestamp('claimed_until', { withTimezone: true }),
  },
  (t) => [
    index().on(t.status),
    index().on(t.applicantId),
    index().on(t.batchId),
    // A candidate has one counted sheet per shift.
    uniqueIndex('one_read_sheet_per_candidate').on(t.applicantId, t.shift).where(sql`status = 'read'`),
  ],
);

// Answer keys are data, versioned per shift. Never edited: a change is a new version.
export const answerKeys = evaluationSchema.table(
  'answer_keys',
  {
    id: serial('id').primaryKey(),
    shift: integer('shift').notNull(),
    version: integer('version').notNull(),
    stage: text('stage').notNull(), // provisional | final
    items: jsonb('items').$type<{ q: number; correct: string[]; dropped: boolean }[]>().notNull(),
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.shift, t.version)],
);

// Primary key (sheet, key): a sheet is scored at most once per key version.
export const scores = evaluationSchema.table(
  'scores',
  {
    sheetId: text('sheet_id').notNull(),
    keyId: integer('key_id').notNull(),
    quarters: integer('quarters').notNull(),
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    blank: integer('blank').notNull(),
    dropped: integer('dropped').notNull(),
    outcomes: text('outcomes').notNull(),
    runId: uuid('run_id'),
    computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.sheetId, t.keyId] }), index().on(t.keyId)],
);

export const scoreRuns = evaluationSchema.table('score_runs', {
  id: uuid('id').primaryKey(),
  shift: integer('shift').notNull(),
  keyId: integer('key_id').notNull(),
  status: text('status').notNull(), // running | completed
  totalChunks: integer('total_chunks').notNull(),
  doneChunks: integer('done_chunks').notNull().default(0),
  // When set, finishing this run continues the saga into result preparation.
  autoPrepare: jsonb('auto_prepare').$type<{ publishAt: string; reason: string } | null>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});

export const scoreRunChunks = evaluationSchema.table(
  'score_run_chunks',
  {
    runId: uuid('run_id').notNull(),
    chunkNo: integer('chunk_no').notNull(),
    sheetIds: text('sheet_ids').array().notNull(),
    status: text('status').notNull(), // pending | done
    doneAt: timestamp('done_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.runId, t.chunkNo] })],
);

// Normalisation is versioned data: the keys used, the statistics computed
// and any fault that was injected for testing are all recorded.
export const normalisationRuns = evaluationSchema.table('normalisation_runs', {
  version: serial('version').primaryKey(),
  keyIds: jsonb('key_ids').$type<Record<string, number>>().notNull(),
  params: jsonb('params').notNull(),
  faults: jsonb('faults'),
  reason: text('reason').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// Every mark points at its sheet, its key version and its normalisation
// version (invariant 5).
export const marks = evaluationSchema.table(
  'marks',
  {
    normalisationVersion: integer('normalisation_version').notNull(),
    applicantId: uuid('applicant_id').notNull(),
    sheetId: text('sheet_id').notNull(),
    keyId: integer('key_id').notNull(),
    quarters: integer('quarters').notNull(),
    wrong: integer('wrong').notNull(),
    normalised: doublePrecision('normalised').notNull(),
  },
  (t) => [primaryKey({ columns: [t.normalisationVersion, t.applicantId] })],
);

// A published result is never edited. A correction is a new revision with a
// reason (invariant 7). "Published" means publish_at has passed.
export const resultRevisions = evaluationSchema.table('result_revisions', {
  revisionNo: integer('revision_no').primaryKey(),
  requestId: text('request_id').notNull().unique(),
  normalisationVersion: integer('normalisation_version').notNull(),
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
  reason: text('reason').notNull(),
  isCorrection: boolean('is_correction').notNull(),
  snapshotKey: text('snapshot_key').notNull(),
  checksum: text('checksum').notNull(),
  entryCount: integer('entry_count').notNull(),
  departmentsAffected: jsonb('departments_affected').$type<string[]>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// The merit list of each revision.
export const resultEntries = evaluationSchema.table(
  'result_entries',
  {
    revisionNo: integer('revision_no').notNull(),
    applicantId: uuid('applicant_id').notNull(),
    regNo: text('reg_no').notNull(),
    shift: integer('shift').notNull(),
    quarters: integer('quarters').notNull(),
    normalised: doublePrecision('normalised').notNull(),
    wrong: integer('wrong').notNull(),
    rank: integer('rank').notNull(),
    selected: boolean('selected').notNull(),
    departmentCode: text('department_code'),
    changed: boolean('changed').notNull(),
  },
  (t) => [primaryKey({ columns: [t.revisionNo, t.applicantId] }), index().on(t.revisionNo, t.rank)],
);

export const objections = evaluationSchema.table(
  'objections',
  {
    id: uuid('id').primaryKey(),
    applicantId: uuid('applicant_id').notNull(),
    shift: integer('shift').notNull(),
    questionNo: integer('question_no').notNull(),
    claimedAnswer: text('claimed_answer').notNull(),
    // awaiting_payment | filed | upheld | rejected
    status: text('status').notNull(),
    paymentId: uuid('payment_id'),
    decisionReason: text('decision_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (t) => [unique().on(t.applicantId, t.shift, t.questionNo), index().on(t.shift, t.questionNo, t.status)],
);

export const outbox = outboxTable(evaluationSchema);
export const inbox = inboxTable(evaluationSchema);
