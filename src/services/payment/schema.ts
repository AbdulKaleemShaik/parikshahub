import { sql } from 'drizzle-orm';
import { bigserial, boolean, index, integer, jsonb, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { inboxTable, outboxTable } from '../../common/db';

export const paymentSchema = pgSchema('payment');

// Payment states:
//   created            row exists; gateway order may not exist yet (create timed out)
//   pending            gateway order exists, waiting for the candidate to pay
//   captured           money taken and counted as THE payment for its purpose
//   failed             gateway confirmed failure (via status query)
//   superseded         abandoned because another order for the same purpose was captured
//   duplicate_captured money taken but another payment already counts; refunded
export const payments = paymentSchema.table(
  'payments',
  {
    id: uuid('id').primaryKey(),
    applicantId: uuid('applicant_id').notNull(),
    purpose: text('purpose').notNull(), // exam_fee | objection
    refId: uuid('ref_id'), // objection id for objection fees
    amount: integer('amount').notNull(),
    status: text('status').notNull(),
    gatewayOrderId: text('gateway_order_id').unique(),
    gatewayTxnId: text('gateway_txn_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    capturedAt: timestamp('captured_at', { withTimezone: true }),
  },
  (t) => [
    // At most one live (or counted) exam-fee payment per applicant, and one per
    // objection. This is the database's guarantee behind invariant 1.
    uniqueIndex('one_live_exam_fee')
      .on(t.applicantId)
      .where(sql`purpose = 'exam_fee' and status in ('created', 'pending', 'captured')`),
    uniqueIndex('one_live_objection_fee')
      .on(t.refId)
      .where(sql`purpose = 'objection' and status in ('created', 'pending', 'captured')`),
    index().on(t.status, t.updatedAt),
    index().on(t.applicantId),
  ],
);

// One refund per payment, ever. The refund id doubles as the gateway
// idempotency key, so a retried refund call cannot move money twice.
export const refunds = paymentSchema.table('refunds', {
  id: uuid('id').primaryKey(),
  paymentId: uuid('payment_id').notNull().unique(),
  applicantId: uuid('applicant_id').notNull(),
  objectionId: uuid('objection_id'),
  amount: integer('amount').notNull(),
  reason: text('reason').notNull(),
  status: text('status').notNull(), // pending | processed
  gatewayRefundId: text('gateway_refund_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  processedAt: timestamp('processed_at', { withTimezone: true }),
});

// Raw log of every callback, valid or not, for audit and disputes.
export const gatewayCallbacks = paymentSchema.table('gateway_callbacks', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  gatewayOrderId: text('gateway_order_id'),
  body: jsonb('body').notNull(),
  signatureOk: boolean('signature_ok').notNull(),
  outcome: text('outcome').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

// Local copies of what this service needs from others (filled by events).
export const feeAccounts = paymentSchema.table('fee_accounts', {
  applicantId: uuid('applicant_id').primaryKey(),
  feeWaived: boolean('fee_waived').notNull(),
});

export const objectionRefs = paymentSchema.table('objection_refs', {
  objectionId: uuid('objection_id').primaryKey(),
  applicantId: uuid('applicant_id').notNull(),
  amount: integer('amount').notNull(),
  // null until decided
  upheld: boolean('upheld'),
});

export const outbox = outboxTable(paymentSchema);
export const inbox = inboxTable(paymentSchema);
