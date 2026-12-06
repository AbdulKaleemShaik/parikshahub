import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db, Tx } from '../../common/db';
import { logger } from '../../common/logger';
import type { Outbox } from '../../common/outbox';
import { payments, refunds } from './schema';

export const REFUND_QUEUE = 'payment-refunds';

type Payment = typeof payments.$inferSelect;

// Lock every payment for the same purpose (same applicant's exam fee, or the
// same objection) so two callbacks for different orders cannot both count.
async function lockSiblings(tx: Tx, p: Payment) {
  const where =
    p.purpose === 'exam_fee'
      ? and(eq(payments.applicantId, p.applicantId), eq(payments.purpose, 'exam_fee'))
      : and(eq(payments.refId, p.refId!), eq(payments.purpose, 'objection'));
  return tx.select().from(payments).where(where).orderBy(payments.id).for('update');
}

export async function scheduleRefund(tx: Tx, box: Outbox, p: Payment, reason: string) {
  const id = randomUUID();
  const inserted = await tx
    .insert(refunds)
    .values({
      id,
      paymentId: p.id,
      applicantId: p.applicantId,
      objectionId: p.purpose === 'objection' ? p.refId : null,
      amount: p.amount,
      reason,
      status: 'pending',
    })
    .onConflictDoNothing({ target: refunds.paymentId })
    .returning({ id: refunds.id });
  if (inserted.length) {
    await box.job(tx, REFUND_QUEUE, 'refund', { refundId: id }, { jobId: `refund-${id}` });
  }
  return inserted.length > 0;
}

// Apply what the gateway told us about an order. Safe to call any number of
// times, in any order, from callbacks or status queries.
//
// Rules (docs/solution.md, "Payments"):
//   - capture is a fact: a signed callback or a status query saying
//     "captured" is applied immediately and never undone except by refund;
//   - "failed" is applied only when the status query confirms it;
//   - if another payment for the same purpose already counts, this capture
//     is a duplicate charge and is refunded.
export async function applyGatewayStatus(
  db: Db,
  box: Outbox,
  gatewayOrderId: string,
  status: 'created' | 'captured' | 'failed',
  txnId: string | null,
  source: 'callback' | 'status_query',
  merchantRef?: string,
): Promise<string> {
  return db.transaction(async (tx) => {
    let [found] = await tx.select().from(payments).where(eq(payments.gatewayOrderId, gatewayOrderId));
    if (!found && merchantRef) {
      // Our create-order call timed out, so we never learned the gateway's
      // order id. merchantRef is our payment id: adopt the order now.
      const [byRef] = await tx
        .update(payments)
        .set({ gatewayOrderId, updatedAt: new Date() })
        .where(and(eq(payments.id, merchantRef), isNull(payments.gatewayOrderId)))
        .returning();
      found = byRef;
    }
    if (!found) return 'unknown_order';
    const siblings = await lockSiblings(tx, found);
    const p = siblings.find((s) => s.id === found.id)!;
    const now = new Date();

    if (status === 'captured') {
      if (p.status === 'captured' || p.status === 'duplicate_captured') return 'already_applied';

      const counted = siblings.find((s) => s.id !== p.id && s.status === 'captured');
      if (counted) {
        await tx
          .update(payments)
          .set({ status: 'duplicate_captured', gatewayTxnId: txnId, capturedAt: now, updatedAt: now })
          .where(eq(payments.id, p.id));
        await scheduleRefund(tx, box, p, `duplicate charge; payment ${counted.id} already counts`);
        logger.warn({ paymentId: p.id, counted: counted.id }, 'duplicate capture, refunding');
        return 'duplicate_refunded';
      }

      // Any other open order for this purpose is abandoned. If it gets paid
      // later it will land in the branch above and be refunded.
      const others = siblings.filter((s) => s.id !== p.id && (s.status === 'created' || s.status === 'pending'));
      if (others.length) {
        await tx
          .update(payments)
          .set({ status: 'superseded', updatedAt: now })
          .where(inArray(payments.id, others.map((o) => o.id)));
      }
      await tx
        .update(payments)
        .set({ status: 'captured', gatewayTxnId: txnId, capturedAt: now, updatedAt: now })
        .where(eq(payments.id, p.id));

      if (p.purpose === 'exam_fee') {
        await box.event(tx, 'payment.fee_paid', {
          applicantId: p.applicantId,
          paymentId: p.id,
          amount: p.amount,
          paidAt: now.toISOString(),
        });
      } else {
        await box.event(tx, 'payment.objection_fee_paid', {
          objectionId: p.refId!,
          applicantId: p.applicantId,
          paymentId: p.id,
          amount: p.amount,
        });
      }
      return 'captured';
    }

    if (status === 'failed') {
      if (source !== 'status_query') return 'needs_confirmation';
      if (p.status !== 'created' && p.status !== 'pending') return 'ignored';
      await tx.update(payments).set({ status: 'failed', updatedAt: now }).where(eq(payments.id, p.id));
      return 'failed';
    }

    // Gateway says the order exists but is unpaid.
    if (p.status === 'created') {
      await tx.update(payments).set({ status: 'pending', updatedAt: now }).where(eq(payments.id, p.id));
    }
    await tx.update(payments).set({ lastCheckedAt: now }).where(eq(payments.id, p.id));
    return 'pending';
  });
}

// Orders we are unsure about: created without a gateway id (create timed
// out), or pending for a while.
export async function ordersToReconcile(db: Db, olderThanSec: number, limit = 200) {
  return db
    .select()
    .from(payments)
    .where(
      and(
        inArray(payments.status, ['created', 'pending']),
        sql`coalesce(${payments.lastCheckedAt}, ${payments.createdAt}) < now() - make_interval(secs => ${olderThanSec})`,
      ),
    )
    .limit(limit);
}

