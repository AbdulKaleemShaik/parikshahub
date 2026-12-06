import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { candidateId, requireRole } from '../../common/auth';
import { config } from '../../common/config';
import { createDb, type Db } from '../../common/db';
import { conflict, forbidden, HttpError, isUniqueViolation, notFound } from '../../common/errors';
import type { ApplicantV1, ApplicantV2 } from '../../common/events';
import { logger } from '../../common/logger';
import { makeOutbox } from '../../common/outbox';
import { queue, startWorker } from '../../common/queues';
import { FEES } from '../../common/reference';
import type { InvariantResult, ServiceDefinition } from '../../common/service';
import { verify } from '../../common/signing';
import { gateway } from './gateway';
import { applyGatewayStatus, ordersToReconcile, REFUND_QUEUE, scheduleRefund } from './payments';
import * as schema from './schema';
import { feeAccounts, gatewayCallbacks, inbox, objectionRefs, outbox, payments, refunds } from './schema';

const { db } = createDb('payment', schema);
const box = makeOutbox(outbox);
const RECONCILE_QUEUE = 'payment-reconcile';

type Purpose = 'exam_fee' | 'objection';

function checkoutUrl(orderId: string) {
  return `${config.publicUrl}/sim/gateway/checkout/${orderId}`;
}

// Open (or reuse) an order. Paying twice is prevented here for the normal
// case, and by applyGatewayStatus for everything else.
async function openOrder(applicantId: string, purpose: Purpose, refId: string | null, amount: number) {
  const pick = async () =>
    db.transaction(async (tx) => {
      const where =
        purpose === 'exam_fee'
          ? and(eq(payments.applicantId, applicantId), eq(payments.purpose, 'exam_fee'))
          : and(eq(payments.refId, refId!), eq(payments.purpose, 'objection'));
      const existing = await tx.select().from(payments).where(where).for('update');
      const paid = existing.find((p) => p.status === 'captured');
      if (paid) throw conflict('Already paid', { paymentId: paid.id });
      const live = existing.find((p) => p.status === 'created' || p.status === 'pending');
      if (live) return live;
      const [row] = await tx
        .insert(payments)
        .values({ id: randomUUID(), applicantId, purpose, refId, amount, status: 'created' })
        .returning();
      return row;
    });

  let row;
  try {
    row = await pick();
  } catch (err) {
    // Two requests raced to create the first order; the other one won.
    if (!isUniqueViolation(err)) throw err;
    row = await pick();
  }

  if (!row.gatewayOrderId) {
    try {
      // merchantRef = our payment id, so a retried create returns the same order.
      const order = await gateway.createOrder(row.id, applicantId, purpose, amount);
      await db
        .update(payments)
        .set({ gatewayOrderId: order.orderId, status: 'pending', updatedAt: new Date() })
        .where(and(eq(payments.id, row.id), eq(payments.status, 'created')));
      row = { ...row, gatewayOrderId: order.orderId, status: 'pending' };
    } catch (err) {
      logger.warn({ err: (err as Error).message, paymentId: row.id }, 'gateway create order failed; reconciler will follow up');
      return {
        paymentId: row.id,
        status: 'created',
        message: 'The payment gateway is slow to respond. Try again in a minute; you will not be charged twice.',
      };
    }
  }
  return { paymentId: row.id, status: row.status, orderId: row.gatewayOrderId, checkoutUrl: checkoutUrl(row.gatewayOrderId!) };
}

// Idempotent; also re-created after a test reset wipes the queue.
function ensureReconcileSchedule() {
  return queue(RECONCILE_QUEUE).upsertJobScheduler('reconcile-every-15s', { every: 15_000 }, { name: 'reconcile', data: { input: {} } });
}

async function reconcileOnce(database: Db) {
  const due = await ordersToReconcile(database, 30);
  let changed = 0;
  for (const p of due) {
    try {
      const order = p.gatewayOrderId
        ? await gateway.getOrder(p.gatewayOrderId)
        : await gateway.findByMerchantRef(p.id);
      if (!order) {
        // Gateway never created it. Mark checked; after an hour give up.
        const ageMin = (Date.now() - p.createdAt.getTime()) / 60000;
        await database
          .update(payments)
          .set(ageMin > 60 ? { status: 'failed', updatedAt: new Date() } : { lastCheckedAt: new Date() })
          .where(eq(payments.id, p.id));
        continue;
      }
      if (!p.gatewayOrderId) {
        await database
          .update(payments)
          .set({ gatewayOrderId: order.orderId, status: 'pending', updatedAt: new Date() })
          .where(and(eq(payments.id, p.id), eq(payments.status, 'created')));
      }
      const outcome = await applyGatewayStatus(database, box, order.orderId, order.status, order.txnId, 'status_query');
      if (outcome !== 'pending') changed++;
    } catch (err) {
      logger.warn({ err: (err as Error).message, paymentId: p.id }, 'reconcile failed for order');
    }
  }
  return { checked: due.length, changed };
}

async function invariants(): Promise<InvariantResult[]> {
  const q = async (text: string) => (await db.execute<Record<string, unknown>>(sql.raw(text))).rows;
  const doubleCounted = await q(`
    select applicant_id, count(*)::int as n from payment.payments
    where purpose = 'exam_fee' and status = 'captured'
    group by applicant_id having count(*) > 1 limit 20`);
  const duplicateWithoutRefund = await q(`
    select p.id from payment.payments p left join payment.refunds r on r.payment_id = p.id
    where p.status = 'duplicate_captured' and r.id is null limit 20`);
  const upheldWithoutRefund = await q(`
    select o.objection_id from payment.objection_refs o
    join payment.payments p on p.ref_id = o.objection_id and p.purpose = 'objection' and p.status = 'captured'
    left join payment.refunds r on r.payment_id = p.id
    where o.upheld = true and r.id is null limit 20`);
  const refundWithoutReason = await q(`
    select r.id from payment.refunds r
    join payment.payments p on p.id = r.payment_id
    left join payment.objection_refs o on o.objection_id = r.objection_id
    where not (p.status = 'duplicate_captured' or (r.objection_id is not null and o.upheld = true)) limit 20`);
  return [
    { id: 'I1.fee_once', description: 'No applicant has more than one counted exam-fee payment', ok: doubleCounted.length === 0, detail: doubleCounted },
    { id: 'I1.duplicate_refunded', description: 'Every duplicate capture has a refund', ok: duplicateWithoutRefund.length === 0, detail: duplicateWithoutRefund },
    { id: 'I1.upheld_refunded', description: 'Every upheld, paid objection has a refund', ok: upheldWithoutRefund.length === 0, detail: upheldWithoutRefund },
    { id: 'I1.no_stray_refunds', description: 'Refunds exist only for duplicates and upheld objections', ok: refundWithoutReason.length === 0, detail: refundWithoutReason },
  ];
}

const definition: ServiceDefinition = {
  name: 'payment',
  db,
  migrationsFolder: path.join(import.meta.dirname, 'migrations'),
  outbox,
  inbox,
  queues: [REFUND_QUEUE, RECONCILE_QUEUE],
  invariants,
  onReset: async () => {
    await ensureReconcileSchedule();
  },

  handlers: {
    'applicant.registered': {
      version: 2,
      handle: async (tx, d: ApplicantV2) => {
        await tx.insert(feeAccounts).values({ applicantId: d.applicantId, feeWaived: d.feeWaived }).onConflictDoNothing();
      },
    },
    'applicant.registered_batch': {
      version: 1,
      handle: async (tx, d: { applicants: ApplicantV1[] }) => {
        if (!d.applicants.length) return;
        await tx
          .insert(feeAccounts)
          .values(d.applicants.map((a) => ({ applicantId: a.applicantId, feeWaived: a.feeWaived })))
          .onConflictDoNothing();
      },
    },
    'evaluation.objection_created': {
      version: 1,
      handle: async (tx, d: { objectionId: string; applicantId: string; amount: number }) => {
        await tx.insert(objectionRefs).values(d).onConflictDoNothing();
      },
    },
    'evaluation.objection_decided': {
      version: 1,
      // Refund exactly once: scheduleRefund inserts against a unique
      // payment_id, so a redelivered or repeated decision does nothing.
      handle: async (tx, d: { objectionId: string; upheld: boolean }) => {
        await tx.update(objectionRefs).set({ upheld: d.upheld }).where(eq(objectionRefs.objectionId, d.objectionId));
        if (!d.upheld) return;
        const [paid] = await tx
          .select()
          .from(payments)
          .where(and(eq(payments.refId, d.objectionId), eq(payments.purpose, 'objection'), eq(payments.status, 'captured')));
        if (paid) await scheduleRefund(tx, box, paid, 'objection upheld');
      },
    },
  },

  workers: {
    refunds: () =>
      startWorker<{ refundId: string }>(
        REFUND_QUEUE,
        async ({ refundId }) => {
          const [r] = await db.select().from(refunds).where(eq(refunds.id, refundId));
          if (!r || r.status === 'processed') return 'nothing_to_do';
          const [p] = await db.select().from(payments).where(eq(payments.id, r.paymentId));
          // Idempotency key = refund id: the gateway refunds at most once
          // even if we crash after calling it and run this job again.
          const res = await gateway.refund(r.id, p.gatewayOrderId!, r.amount);
          await db.transaction(async (tx) => {
            const done = await tx
              .update(refunds)
              .set({ status: 'processed', gatewayRefundId: res.refundId, processedAt: new Date() })
              .where(and(eq(refunds.id, r.id), eq(refunds.status, 'pending')))
              .returning();
            if (done.length) {
              await box.event(tx, 'payment.refund_issued', {
                refundId: r.id,
                paymentId: r.paymentId,
                applicantId: r.applicantId,
                objectionId: r.objectionId,
                amount: r.amount,
                reason: r.reason,
              });
            }
          });
          return 'refunded';
        },
        { concurrency: 8 },
      ),
    reconciler: () => {
      void ensureReconcileSchedule();
      startWorker(RECONCILE_QUEUE, () => reconcileOnce(db), { concurrency: 1 });
    },
  },

  routes: (r) => {
    // Gateway -> us. Signed. Always answer quickly; the gateway retries on
    // non-2xx, and we would rather reconcile than make it wait.
    r.post('/gateway/callback', async (req, res) => {
      const raw = req.rawBody ?? JSON.stringify(req.body);
      const ok = verify(config.gatewaySecret, raw, req.header('x-signature'));
      const body = z
        .object({
          orderId: z.string(),
          merchantRef: z.string(),
          status: z.enum(['created', 'captured', 'failed']),
          txnId: z.string().nullable(),
        })
        .safeParse(req.body);
      if (!ok || !body.success) {
        await db.insert(gatewayCallbacks).values({ gatewayOrderId: null, body: req.body ?? {}, signatureOk: ok, outcome: 'rejected' });
        throw new HttpError(401, 'Bad signature or body', 'invalid_callback');
      }
      const outcome = await applyGatewayStatus(db, box, body.data.orderId, body.data.status, body.data.txnId, 'callback', body.data.merchantRef);
      await db.insert(gatewayCallbacks).values({ gatewayOrderId: body.data.orderId, body: req.body, signatureOk: true, outcome });
      if (outcome === 'needs_confirmation') {
        // A "failed" callback is only believed after a status query.
        await db.update(payments).set({ lastCheckedAt: new Date(0) }).where(eq(payments.gatewayOrderId, body.data.orderId));
      }
      res.json({ received: true, outcome });
    });

    r.post('/fee/order', requireRole('candidate'), async (req, res) => {
      const applicantId = candidateId(req);
      const [acct] = await db.select().from(feeAccounts).where(eq(feeAccounts.applicantId, applicantId));
      if (!acct) throw new HttpError(409, 'Your application is still being processed. Try again in a few seconds.', 'not_ready');
      if (acct.feeWaived) throw conflict('Your fee is waived; no payment is needed.');
      res.json(await openOrder(applicantId, 'exam_fee', null, FEES.examFee));
    });

    r.post('/objections/:objectionId/order', requireRole('candidate'), async (req, res) => {
      const applicantId = candidateId(req);
      const objectionId = z.string().uuid().parse(req.params.objectionId);
      const [ref] = await db.select().from(objectionRefs).where(eq(objectionRefs.objectionId, objectionId));
      if (!ref) throw new HttpError(409, 'Objection not registered yet. Try again in a few seconds.', 'not_ready');
      if (ref.applicantId !== applicantId) throw forbidden();
      res.json(await openOrder(applicantId, 'objection', objectionId, ref.amount));
    });

    r.get('/me', requireRole('candidate'), async (req, res) => {
      const applicantId = candidateId(req);
      const rows = await db
        .select({
          paymentId: payments.id,
          purpose: payments.purpose,
          refId: payments.refId,
          amount: payments.amount,
          status: payments.status,
          orderId: payments.gatewayOrderId,
          createdAt: payments.createdAt,
          capturedAt: payments.capturedAt,
        })
        .from(payments)
        .where(eq(payments.applicantId, applicantId))
        .orderBy(payments.createdAt);
      const myRefunds = await db.select().from(refunds).where(eq(refunds.applicantId, applicantId));
      res.json({ payments: rows, refunds: myRefunds });
    });

    // Re-check one order now (candidate clicked "I paid, check again").
    r.post('/payments/:paymentId/check', requireRole('candidate', 'finance'), async (req, res) => {
      const [p] = await db.select().from(payments).where(eq(payments.id, String(req.params.paymentId)));
      if (!p) throw notFound();
      if (req.user!.role === 'candidate' && p.applicantId !== req.user!.applicantId) throw forbidden();
      await db.update(payments).set({ lastCheckedAt: new Date(0) }).where(eq(payments.id, p.id));
      res.json(await reconcileOnce(db));
    });

    r.get('/admin/summary', requireRole('finance', 'admin'), async (_req, res) => {
      const byStatus = await db.execute(sql`
        select purpose, status, count(*)::int as n, sum(amount)::int as amount
        from payment.payments group by purpose, status order by purpose, status`);
      const refundTotals = await db.execute(sql`
        select status, count(*)::int as n, sum(amount)::int as amount from payment.refunds group by status`);
      res.json({ payments: byStatus.rows, refunds: refundTotals.rows });
    });

    r.get('/admin/payments', requireRole('finance', 'admin'), async (req, res) => {
      const applicantId = z.string().uuid().parse(req.query.applicantId);
      const rows = await db.select().from(payments).where(eq(payments.applicantId, applicantId));
      const rs = await db.select().from(refunds).where(eq(refunds.applicantId, applicantId));
      res.json({ payments: rows, refunds: rs });
    });

    // Run reconciliation now instead of waiting for the next tick.
    r.post('/admin/reconcile', requireRole('finance', 'admin'), async (_req, res) => {
      await db.update(payments).set({ lastCheckedAt: new Date(0) }).where(sql`status in ('created', 'pending')`);
      res.json(await reconcileOnce(db));
    });
  },
};

export default definition;
