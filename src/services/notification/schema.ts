import { bigserial, index, integer, jsonb, pgSchema, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { inboxTable, outboxTable } from '../../common/db';

export const notificationSchema = pgSchema('notification');

export const contacts = notificationSchema.table('contacts', {
  applicantId: uuid('applicant_id').primaryKey(),
  regNo: text('reg_no').notNull(),
  name: text('name').notNull(),
  phone: text('phone').notNull(),
});

// One row per (notification, channel). The unique key is invariant 9: the
// same notification can never be sent twice on the same channel.
//   scheduled -> queued -> sending -> sent -> delivered
//                                          \-> unconfirmed (no receipt in time; other channel tried)
export const messages = notificationSchema.table(
  'messages',
  {
    id: uuid('id').primaryKey(),
    applicantId: uuid('applicant_id').notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    kind: text('kind').notNull(),
    channel: text('channel').notNull(), // sms | whatsapp
    body: text('body').notNull(),
    status: text('status').notNull(),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    attemptAt: timestamp('attempt_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    queuedAt: timestamp('queued_at', { withTimezone: true }),
    fallbackOf: uuid('fallback_of'),
    vendorRef: text('vendor_ref'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('once_per_channel').on(t.dedupeKey, t.channel),
    index().on(t.status, t.dueAt),
    index().on(t.status, t.channel, t.attemptAt),
    index().on(t.applicantId),
  ],
);

// Signed pushes to recruiting departments, delivered in order per department
// and retried (by system-clock time) until they succeed.
export const departmentDeliveries = notificationSchema.table(
  'department_deliveries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    eventId: uuid('event_id').notNull().unique(),
    departmentCode: text('department_code').notNull(),
    revisionNo: integer('revision_no').notNull(),
    payload: jsonb('payload').notNull(),
    status: text('status').notNull(), // pending | delivered
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
    lastError: text('last_error'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  },
  (t) => [unique().on(t.departmentCode, t.revisionNo), index().on(t.status, t.nextAttemptAt)],
);

// Who each department had selected in each revision, to describe changes.
export const departmentSelections = notificationSchema.table(
  'department_selections',
  {
    revisionNo: integer('revision_no').notNull(),
    departmentCode: text('department_code').notNull(),
    selected: jsonb('selected').$type<{ regNo: string; rank: number; normalised: number }[]>().notNull(),
  },
  (t) => [unique().on(t.revisionNo, t.departmentCode)],
);

export const outbox = outboxTable(notificationSchema);
export const inbox = inboxTable(notificationSchema);
