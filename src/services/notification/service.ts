import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Worker } from 'bullmq';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { raiseAlert } from '../../common/alerts';
import { requireRole } from '../../common/auth';
import { clock } from '../../common/clock';
import { config } from '../../common/config';
import { createDb, type Tx } from '../../common/db';
import { unauthorized } from '../../common/errors';
import type { ApplicantV1, IssuedCard } from '../../common/events';
import { logger } from '../../common/logger';
import { enqueue, queue, startWorker } from '../../common/queues';
import { SHIFTS } from '../../common/reference';
import type { InvariantResult, ServiceDefinition } from '../../common/service';
import { departmentSecret, sign } from '../../common/signing';
import { inBatches, readSnapshot } from '../../common/snapshot';
import * as schema from './schema';
import { contacts, departmentDeliveries, departmentSelections, inbox, messages, outbox } from './schema';

const { db } = createDb('notification', schema, 15);

const SMS_QUEUE = 'notify-sms';
const WHATSAPP_QUEUE = 'notify-whatsapp';
const BATCH = 100;
// Back-pressure: stop moving messages onto a channel's queue while it is
// this far behind. The rest wait in Postgres, safe, until the vendor catches up.
const MAX_QUEUED_JOBS = 30;

type Channel = 'sms' | 'whatsapp';
const queueFor = (c: Channel) => (c === 'sms' ? SMS_QUEUE : WHATSAPP_QUEUE);
const otherChannel = (c: Channel): Channel => (c === 'sms' ? 'whatsapp' : 'sms');

interface NewMessage {
  applicantId: string;
  dedupeKey: string;
  kind: string;
  channel: Channel;
  body: string;
  dueAt: Date;
}

async function schedule(tx: Tx, list: NewMessage[]) {
  for (let i = 0; i < list.length; i += 2000) {
    await tx
      .insert(messages)
      .values(list.slice(i, i + 2000).map((m) => ({ id: randomUUID(), ...m, status: 'scheduled' })))
      .onConflictDoNothing({ target: [messages.dedupeKey, messages.channel] });
  }
}

// ---------------------------------------------------------------------------
// Result day: who gets told, on which channel
// ---------------------------------------------------------------------------
// SMS alone cannot reach 9 lakh people in 30 minutes at 100/s (that takes
// 2.5 hours). So candidates are split: as many as SMS can reach inside the
// window go by SMS, the rest by WhatsApp. Anyone not confirmed on their first
// channel is tried once on the other. docs/solution.md, "Notifications".
function primaryChannels(count: number): Channel[] {
  const smsCapacity = Math.floor(config.sms.ratePerSecond * config.resultNotifyWindowSec * 0.9);
  return Array.from({ length: count }, (_, i) => (i < smsCapacity ? 'sms' : 'whatsapp'));
}

async function stageResultNotifications(tx: Tx, d: { revisionNo: number; publishAt: string; reason: string; isCorrection: boolean; snapshotKey: string; departmentsAffected: string[] }) {
  const publishAt = new Date(d.publishAt);
  const toNotify: { applicantId: string; regNo: string; rank: number }[] = [];
  const byDept = new Map<string, { regNo: string; rank: number; normalised: number }[]>();

  for await (const batch of inBatches(readSnapshot(d.snapshotKey), 5000)) {
    for (const e of batch) {
      if (e.kind === 'header') continue;
      // First publication: everyone. Correction: only those whose result changed.
      if (!d.isCorrection || e.changed) toNotify.push({ applicantId: e.applicantId, regNo: e.regNo, rank: e.rank });
      if (e.selected && e.departmentCode) {
        const list = byDept.get(e.departmentCode) ?? [];
        list.push({ regNo: e.regNo, rank: e.rank, normalised: e.normalised });
        byDept.set(e.departmentCode, list);
      }
    }
  }

  toNotify.sort((a, b) => a.rank - b.rank);
  const channels = primaryChannels(toNotify.length);
  const link = `${config.publicUrl}/results`;
  await schedule(
    tx,
    toNotify.map((n, i) => ({
      applicantId: n.applicantId,
      dedupeKey: `result-${d.revisionNo}-${n.applicantId}`,
      kind: d.isCorrection ? 'result_corrected' : 'result_published',
      channel: channels[i],
      body: d.isCorrection
        ? `SSRB: Your exam result was revised (revision ${d.revisionNo}): ${d.reason}. See what changed at ${link}`
        : `SSRB: Exam results are out. Reg ${n.regNo}: check your result at ${link}`,
      dueAt: publishAt,
    })),
  );

  // Department pushes, staged for the publication minute.
  const prevRows = d.revisionNo > 1 ? await tx.select().from(departmentSelections).where(eq(departmentSelections.revisionNo, d.revisionNo - 1)) : [];
  const prev = new Map(prevRows.map((r) => [r.departmentCode, r.selected]));
  for (const [code, selected] of byDept) {
    await tx.insert(departmentSelections).values({ revisionNo: d.revisionNo, departmentCode: code, selected }).onConflictDoNothing();
  }
  for (const code of d.departmentsAffected) {
    const now = byDept.get(code) ?? [];
    const before = prev.get(code) ?? [];
    const nowSet = new Set(now.map((s) => s.regNo));
    const beforeSet = new Set(before.map((s) => s.regNo));
    const eventId = randomUUID();
    await tx
      .insert(departmentDeliveries)
      .values({
        eventId,
        departmentCode: code,
        revisionNo: d.revisionNo,
        status: 'pending',
        nextAttemptAt: publishAt,
        payload: {
          eventId,
          type: d.isCorrection ? 'selection.corrected' : 'selection.published',
          revisionNo: d.revisionNo,
          publishedAt: publishAt.toISOString(),
          reason: d.reason,
          department: code,
          selected: now,
          added: d.isCorrection ? now.filter((s) => !beforeSet.has(s.regNo)).map((s) => s.regNo) : [],
          removed: d.isCorrection ? before.filter((s) => !nowSet.has(s.regNo)).map((s) => s.regNo) : [],
        },
      })
      .onConflictDoNothing();
  }
  logger.info({ revisionNo: d.revisionNo, messages: toNotify.length, departments: d.departmentsAffected.length }, 'result notifications staged');
}

// ---------------------------------------------------------------------------
// Moving due messages onto the channel queues
// ---------------------------------------------------------------------------

async function backlog(c: Channel) {
  const counts = await queue(queueFor(c)).getJobCounts('waiting', 'prioritized', 'delayed');
  return counts.waiting + counts.prioritized + counts.delayed;
}

async function dispatchDue() {
  for (const channel of ['sms', 'whatsapp'] as Channel[]) {
    const room = MAX_QUEUED_JOBS - (await backlog(channel));
    if (room <= 0) continue;
    const claimed = (
      await db.execute<{ id: string }>(sql`
        update notification.messages set status = 'queued', queued_at = now()
        where id in (
          select id from notification.messages
          where status = 'scheduled' and channel = ${channel} and due_at <= ${clock.now()}
          order by due_at, id limit ${room * BATCH} for update skip locked)
        returning id`)
    ).rows.map((r) => r.id);
    for (let i = 0; i < claimed.length; i += BATCH) {
      const ids = claimed.slice(i, i + BATCH);
      await enqueue(queueFor(channel), 'send', { ids }, { jobId: `${channel}-${ids[0]}` });
    }
  }
}

// Messages claimed but whose job vanished (crash between claim and enqueue).
async function requeueStranded() {
  for (const channel of ['sms', 'whatsapp'] as Channel[]) {
    const ids = (
      await db.execute<{ id: string }>(sql`
        select id from notification.messages
        where status = 'queued' and channel = ${channel} and queued_at < now() - interval '3 minutes'
        order by queued_at limit 2000`)
    ).rows.map((r) => r.id);
    const minute = Math.floor(Date.now() / 60000);
    for (let i = 0; i < ids.length; i += BATCH) {
      await enqueue(queueFor(channel), 'send', { ids: ids.slice(i, i + BATCH) }, { jobId: `${channel}-re-${minute}-${ids[i]}` });
    }
  }
}

// ---------------------------------------------------------------------------
// Sending. At most once per channel: a message is marked "sending" before the
// vendor is called and never sent again on that channel. If we cannot tell
// whether the vendor took it, we wait for a receipt and otherwise use the
// other channel - a candidate may get both an SMS and a WhatsApp, but never
// the same one twice.
// ---------------------------------------------------------------------------

async function sendBatch(channel: Channel, ids: string[]) {
  const url = `${config.simulatorUrl}/${channel === 'sms' ? 'sms' : 'whatsapp'}/send`;
  let sent = 0;
  for (const id of ids) {
    const [m] = await db
      .update(messages)
      .set({ status: 'sending', attemptAt: clock.now() })
      .where(and(eq(messages.id, id), eq(messages.status, 'queued')))
      .returning();
    if (!m) continue;
    const [c] = await db.select().from(contacts).where(eq(contacts.applicantId, m.applicantId));
    if (!c) {
      await db.update(messages).set({ status: 'failed', lastError: 'no contact details' }).where(eq(messages.id, id));
      continue;
    }
    let res: Response | undefined;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to: c.phone, text: m.body, ref: m.id, receiptUrl: `${config.platformUrl}/api/notification/vendors/${channel}/receipt` }),
        signal: AbortSignal.timeout(5000),
      });
    } catch (err) {
      await db.update(messages).set({ status: 'sent', lastError: `unknown outcome: ${(err as Error).message}` }).where(eq(messages.id, id));
      continue;
    }
    if (res.status === 429) {
      // Vendor is full. Nothing was sent: put this one back and pause the queue.
      await db.update(messages).set({ status: 'queued' }).where(and(eq(messages.id, id), eq(messages.status, 'sending')));
      await queue(queueFor(channel)).rateLimit(1000);
      throw Worker.RateLimitError();
    }
    const body = res.ok ? ((await res.json()) as { vendorId?: string }) : null;
    await db
      .update(messages)
      .set({ status: 'sent', vendorRef: body?.vendorId ?? null, lastError: res.ok ? null : `vendor said ${res.status}` })
      .where(eq(messages.id, id));
    sent++;
  }
  return { sent };
}

// No receipt in time: try the other channel once; if that also goes
// unconfirmed, the candidate is reported as unreached (helpdesk list + alert).
async function handleMissingReceipts() {
  const now = clock.now();
  for (const channel of ['sms', 'whatsapp'] as Channel[]) {
    const timeoutSec = channel === 'sms' ? config.sms.receiptTimeoutSec : config.whatsapp.receiptTimeoutSec;
    const cutoff = new Date(now.getTime() - timeoutSec * 1000);
    let unreached = 0;
    await db.transaction(async (tx) => {
      const stale = await tx
        .select()
        .from(messages)
        .where(and(eq(messages.channel, channel), inArray(messages.status, ['sent', 'sending']), sql`${messages.attemptAt} < ${cutoff}`))
        .orderBy(asc(messages.attemptAt))
        .limit(2000)
        .for('update', { skipLocked: true });
      if (!stale.length) return;
      await tx.update(messages).set({ status: 'unconfirmed' }).where(inArray(messages.id, stale.map((s) => s.id)));
      for (const s of stale) {
        const inserted = await tx
          .insert(messages)
          .values({ id: randomUUID(), applicantId: s.applicantId, dedupeKey: s.dedupeKey, kind: s.kind, channel: otherChannel(channel), body: s.body, status: 'scheduled', dueAt: now, fallbackOf: s.id })
          .onConflictDoNothing({ target: [messages.dedupeKey, messages.channel] })
          .returning({ id: messages.id });
        if (!inserted.length) {
          const [delivered] = await tx
            .select({ id: messages.id })
            .from(messages)
            .where(and(eq(messages.dedupeKey, s.dedupeKey), eq(messages.status, 'delivered')));
          if (!delivered) unreached++;
        }
      }
      logger.info({ channel, count: stale.length }, 'no receipt in time; falling back to the other channel');
    });
    if (unreached) {
      await raiseAlert({ source: 'notification', severity: 'warning', message: `${unreached} candidates not confirmed on either channel; listed for the helpdesk` });
    }
  }
}

// ---------------------------------------------------------------------------
// Department pushes
// ---------------------------------------------------------------------------

function departmentUrl(code: string) {
  return (process.env.DEPARTMENT_ENDPOINT_TEMPLATE ?? `${config.simulatorUrl}/departments/{code}/hook`).replace('{code}', code);
}

async function deliverToDepartments() {
  const now = clock.now();
  // Claim due deliveries (oldest revision first per department) with a lease.
  const due = (
    await db.execute<{ id: number }>(sql`
      update notification.department_deliveries set next_attempt_at = ${new Date(now.getTime() + 60_000)}
      where id in (
        select d.id from notification.department_deliveries d
        where d.status = 'pending' and d.next_attempt_at <= ${now}
          and not exists (select 1 from notification.department_deliveries e
                          where e.department_code = d.department_code and e.status = 'pending' and e.revision_no < d.revision_no)
        order by d.id limit 20 for update skip locked)
      returning id`)
  ).rows.map((r) => r.id);

  for (const id of due) {
    const [d] = await db.select().from(departmentDeliveries).where(eq(departmentDeliveries.id, id));
    const body = JSON.stringify(d.payload);
    let error: string | null = null;
    try {
      const res = await fetch(departmentUrl(d.departmentCode), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-signature': sign(departmentSecret(config.departmentSigningSecret, d.departmentCode), body),
          'x-event-id': d.eventId,
          'x-revision': String(d.revisionNo),
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (err) {
      error = (err as Error).message;
    }
    if (!error) {
      await db.update(departmentDeliveries).set({ status: 'delivered', deliveredAt: clock.now(), attempts: d.attempts + 1, lastError: null }).where(eq(departmentDeliveries.id, id));
      continue;
    }
    const attempts = d.attempts + 1;
    const delayMs = Math.min(30_000 * 2 ** (attempts - 1), 3600_000);
    await db
      .update(departmentDeliveries)
      .set({ attempts, lastError: error, nextAttemptAt: new Date(clock.nowMs() + delayMs) })
      .where(eq(departmentDeliveries.id, id));
    if (attempts === 5) {
      await raiseAlert({ source: 'notification.departments', severity: 'warning', message: `Department ${d.departmentCode} unreachable for revision ${d.revisionNo} (${error}); still retrying`, ref: d.eventId });
    }
  }
  return due.length;
}

// ---------------------------------------------------------------------------

function loop(name: string, everyMs: number, fn: () => Promise<unknown>) {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await fn();
    } catch (err) {
      logger.error({ err, loop: name }, 'background loop failed');
    } finally {
      busy = false;
    }
  }, everyMs).unref();
}

async function invariants(): Promise<InvariantResult[]> {
  const rows = async (q: string) => (await db.execute<Record<string, unknown>>(sql.raw(q))).rows;
  const dupes = await rows(`
    select dedupe_key, channel, count(*)::int as n from notification.messages group by dedupe_key, channel having count(*) > 1 limit 20`);
  const unreached = await rows(`
    select dedupe_key from notification.messages
    group by dedupe_key
    having bool_and(status in ('unconfirmed', 'failed')) and count(*) >= 2 limit 20`);
  return [
    { id: 'I9.no_duplicate', description: 'No notification sent twice on the same channel', ok: dupes.length === 0, detail: dupes },
    { id: 'I9.everyone_reached', description: 'No candidate left unconfirmed on every channel', ok: unreached.length === 0, detail: unreached },
  ];
}

const definition: ServiceDefinition = {
  name: 'notification',
  db,
  migrationsFolder: path.join(import.meta.dirname, 'migrations'),
  outbox,
  inbox,
  queues: [SMS_QUEUE, WHATSAPP_QUEUE],
  invariants,

  handlers: {
    // Deliberately still reading v1 of this event: this consumer was
    // written before v2 and is "not redeployed yet". It is served the v1
    // shape from the envelope's compat payload (scenario 17).
    'applicant.registered': {
      version: 1,
      knownVersions: [1],
      handle: async (tx, d: ApplicantV1) => {
        await tx.insert(contacts).values({ applicantId: d.applicantId, regNo: d.regNo, name: d.name, phone: d.phone }).onConflictDoNothing();
      },
    },
    'applicant.registered_batch': {
      version: 1,
      handle: async (tx, d: { applicants: ApplicantV1[] }) => {
        if (!d.applicants.length) return;
        await tx
          .insert(contacts)
          .values(d.applicants.map((a) => ({ applicantId: a.applicantId, regNo: a.regNo, name: a.name, phone: a.phone })))
          .onConflictDoNothing();
      },
    },
    'exam.admit_cards_issued': {
      version: 1,
      handle: async (tx, d: { cards: IssuedCard[] }) => {
        const reissued = d.cards.filter((c) => c.reissue);
        await schedule(
          tx,
          reissued.map((c) => ({
            applicantId: c.applicantId,
            dedupeKey: `card-reissued-${c.cardId}`,
            kind: 'admit_card_reissued',
            channel: 'sms' as Channel,
            body: `SSRB: Your admit card was reissued. Centre: ${c.centreName} (${c.centreCode}), ${SHIFTS.find((s) => s.id === c.shift)?.label ?? `shift ${c.shift}`}, seat ${c.seatNo}. Your old card is no longer valid. Download: ${config.publicUrl}/candidate`,
            dueAt: clock.now(),
          })),
        );
      },
    },
    'evaluation.objection_decided': {
      version: 1,
      handle: async (tx, d: { objectionId: string; applicantId: string; upheld: boolean; questionNo: number; reason: string }) => {
        await schedule(tx, [
          {
            applicantId: d.applicantId,
            dedupeKey: `objection-${d.objectionId}`,
            kind: 'objection_decided',
            channel: 'sms',
            body: d.upheld
              ? `SSRB: Your objection on question ${d.questionNo} was upheld (${d.reason}). Your Rs 100 will be refunded.`
              : `SSRB: Your objection on question ${d.questionNo} was not upheld (${d.reason}).`,
            dueAt: clock.now(),
          },
        ]);
      },
    },
    'evaluation.result_revision_scheduled': {
      version: 1,
      handle: (tx, d) => stageResultNotifications(tx, d),
    },
  },

  workers: {
    // One SMS job = up to 100 messages; at most one job per second across
    // all copies of this worker = the vendor's 100 messages a second.
    sms: () =>
      startWorker<{ ids: string[] }>(SMS_QUEUE, ({ ids }) => sendBatch('sms', ids), {
        concurrency: 1,
        limiter: { max: 1, duration: Math.round((1000 * BATCH) / config.sms.ratePerSecond) },
      }),
    whatsapp: () => startWorker<{ ids: string[] }>(WHATSAPP_QUEUE, ({ ids }) => sendBatch('whatsapp', ids), { concurrency: 4 }),
  },

  background: () => {
    loop('dispatch', 500, dispatchDue);
    loop('receipts', 5000, handleMissingReceipts);
    loop('departments', 1000, deliverToDepartments);
    loop('stranded', 60_000, requeueStranded);
  },

  routes: (r) => {
    // Delivery receipts from the vendors.
    r.post('/vendors/:channel/receipt', async (req, res) => {
      if (req.header('x-vendor-token') !== (process.env.VENDOR_WEBHOOK_TOKEN ?? 'vendor-dev-token')) throw unauthorized('Bad vendor token');
      const channel = z.enum(['sms', 'whatsapp']).parse(req.params.channel);
      const body = z.object({ ref: z.string().uuid(), status: z.enum(['delivered', 'failed']) }).parse(req.body);
      // A receipt can arrive after we gave up waiting; delivered is still recorded.
      await db
        .update(messages)
        .set(body.status === 'delivered' ? { status: 'delivered', deliveredAt: clock.now() } : { lastError: 'vendor reported failure' })
        .where(and(eq(messages.id, body.ref), eq(messages.channel, channel)));
      res.json({ ok: true });
    });

    r.get('/admin/summary', requireRole('admin', 'helpdesk'), async (_req, res) => {
      const byStatus = await db.execute(sql`
        select kind, channel, status, count(*)::int as n from notification.messages group by kind, channel, status order by kind, channel, status`);
      const depts = await db.execute(sql`
        select status, count(*)::int as n, max(attempts)::int as max_attempts from notification.department_deliveries group by status`);
      res.json({ messages: byStatus.rows, departments: depts.rows });
    });

    r.get('/admin/departments', requireRole('admin'), async (_req, res) => {
      res.json(
        await db
          .select({ id: departmentDeliveries.id, departmentCode: departmentDeliveries.departmentCode, revisionNo: departmentDeliveries.revisionNo, status: departmentDeliveries.status, attempts: departmentDeliveries.attempts, nextAttemptAt: departmentDeliveries.nextAttemptAt, lastError: departmentDeliveries.lastError, deliveredAt: departmentDeliveries.deliveredAt })
          .from(departmentDeliveries)
          .orderBy(asc(departmentDeliveries.id)),
      );
    });

    r.get('/admin/contacts/:regNo', requireRole('admin', 'helpdesk'), async (req, res) => {
      const [c] = await db.select().from(contacts).where(eq(contacts.regNo, String(req.params.regNo).toUpperCase()));
      res.json({ known: !!c, hasPhone: !!c?.phone });
    });

    r.get('/helpdesk/:regNo', requireRole('helpdesk', 'admin'), async (req, res) => {
      const [c] = await db.select().from(contacts).where(eq(contacts.regNo, String(req.params.regNo).toUpperCase()));
      if (!c) {
        res.json([]);
        return;
      }
      res.json(
        await db
          .select({ kind: messages.kind, channel: messages.channel, status: messages.status, dueAt: messages.dueAt, attemptAt: messages.attemptAt, deliveredAt: messages.deliveredAt })
          .from(messages)
          .where(eq(messages.applicantId, c.applicantId))
          .orderBy(asc(messages.createdAt)),
      );
    });

    // Run the background loops now (tests use this after moving the clock).
    r.post('/admin/tick', requireRole('admin'), async (_req, res) => {
      await dispatchDue();
      await handleMissingReceipts();
      const departments = await deliverToDepartments();
      res.json({ ok: true, departmentDeliveriesAttempted: departments });
    });
  },
};

export default definition;
