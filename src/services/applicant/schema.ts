import { boolean, date, index, integer, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { inboxTable, outboxTable } from '../../common/db';

export const applicantSchema = pgSchema('applicant');

export const regNoSeq = applicantSchema.sequence('reg_no_seq', { startWith: 1 });

export const applicants = applicantSchema.table(
  'applicants',
  {
    id: uuid('id').primaryKey(),
    regNo: text('reg_no').notNull().unique(),
    name: text('name').notNull(),
    dob: date('dob', { mode: 'string' }).notNull(),
    phone: text('phone').notNull().unique(),
    email: text('email'),
    districtPrefs: integer('district_prefs').array().notNull(),
    needsGroundFloor: boolean('needs_ground_floor').notNull().default(false),
    needsScribe: boolean('needs_scribe').notNull().default(false),
    waiverCategory: text('waiver_category').notNull().default('none'),
    // pending | paid | waived
    feeStatus: text('fee_status').notNull(),
    photoKey: text('photo_key'),
    photoVersion: integer('photo_version').notNull().default(0),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull(),
  },
  (t) => [index().on(t.submittedAt)],
);

export const users = applicantSchema.table('users', {
  id: uuid('id').primaryKey(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  role: text('role').notNull(),
  displayName: text('display_name').notNull(),
  applicantId: uuid('applicant_id'),
  departmentCode: text('department_code'),
  hubId: text('hub_id'),
});

export const outbox = outboxTable(applicantSchema);
export const inbox = inboxTable(applicantSchema);
