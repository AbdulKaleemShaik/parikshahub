import path from 'node:path';
import { and, asc, eq, inArray, lt, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { recentAlerts } from '../../common/alerts';
import { armChaos } from '../../common/chaos';
import { candidateId, requireRole } from '../../common/auth';
import { meritChecksum } from '../../common/checksum';
import { clock } from '../../common/clock';
import { config } from '../../common/config';
import { createDb, type Tx } from '../../common/db';
import { badRequest, forbidden, HttpError, notFound } from '../../common/errors';
import { readEvent, type ApplicantV1, type ApplicantV2, type EventEnvelope, type EventType, type IssuedCard } from '../../common/events';
import type { HandlerMap } from '../../common/consumer';
import { logger } from '../../common/logger';
import { redis } from '../../common/redis';
import { getObject } from '../../common/s3';
import type { InvariantResult, ServiceDefinition } from '../../common/service';
import { inBatches, readSnapshot } from '../../common/snapshot';
import * as schema from './schema';
import { admitView, candidates, cardRegistry, cardRuns, eventLog, inbox, outbox, results, revisions } from './schema';

const { db } = createDb('query', schema, 20);

// ---------------------------------------------------------------------------
// Projections: event -> read model. Used live and when rebuilding.
// ---------------------------------------------------------------------------

async function addCandidates(tx: Tx, list: { applicantId: string; regNo: string; name: string; dob: string }[]) {
  if (!list.length) return;
  await tx.insert(candidates).values(list).onConflictDoNothing();
  await tx
    .insert(admitView)
    .values(list.map((c) => ({ applicantId: c.applicantId, regNo: c.regNo })))
    .onConflictDoNothing();
}

async function stageRevision(tx: Tx, d: {
  revisionNo: number;
  publishAt: string;
  reason: string;
  isCorrection: boolean;
  checksum: string;
  entryCount: number;
  normalisationVersion: number;
  departmentsAffected: string[];
  snapshotKey: string;
}) {
  const [exists] = await tx.select({ n: revisions.revisionNo }).from(revisions).where(eq(revisions.revisionNo, d.revisionNo));
  if (exists) return;
  let header: unknown = null;
  let count = 0;
  for await (const batch of inBatches(readSnapshot(d.snapshotKey), 2000)) {
    const entries = batch.filter((e) => {
      if (e.kind === 'header') {
        header = e;
        return false;
      }
      return true;
    });
    if (!entries.length) continue;
    await tx.insert(results).values(
      entries.map((e) => ({
        revisionNo: d.revisionNo,
        applicantId: e.applicantId,
        regNo: e.regNo,
        rank: e.rank,
        normalised: e.normalised,
        selected: e.selected,
        departmentCode: e.departmentCode,
        entry: e,
      })),
    );
    count += entries.length;
  }
  if (count !== d.entryCount) throw new Error(`revision ${d.revisionNo}: snapshot has ${count} entries, event says ${d.entryCount}`);
  await tx.insert(revisions).values({
    revisionNo: d.revisionNo,
    publishAt: new Date(d.publishAt),
    reason: d.reason,
    isCorrection: d.isCorrection,
    checksum: d.checksum,
    entryCount: d.entryCount,
    normalisationVersion: d.normalisationVersion,
    departmentsAffected: d.departmentsAffected,
    header: header ?? {},
  });
}

const projections: HandlerMap = {
  'applicant.registered': {
    version: 2,
    handle: (tx, d: ApplicantV2) => addCandidates(tx, [{ applicantId: d.applicantId, regNo: d.regNo, name: d.fullName, dob: d.dob }]),
  },
  'applicant.registered_batch': {
    version: 1,
    handle: (tx, d: { applicants: ApplicantV1[] }) =>
      addCandidates(tx, d.applicants.map((a) => ({ applicantId: a.applicantId, regNo: a.regNo, name: a.name, dob: a.dob }))),
  },
  'exam.allocation_published': {
    version: 1,
    handle: async (tx, d: { snapshotKey: string }) => {
      for await (const batch of inBatches(readSnapshot(d.snapshotKey), 2000)) {
        const values = sql.join(
          batch.map((b) => sql`(${b.applicantId}::uuid, ${b.regNo}::text, ${b.centreCode}::text, ${b.centreName}::text, ${b.district}::int, ${b.shift}::int, ${b.seatNo}::int, ${b.version}::int)`),
          sql`, `,
        );
        await tx.execute(sql`
          insert into query.admit_view (applicant_id, reg_no, centre_code, centre_name, district, shift, seat_no, allocation_version)
          select * from (values ${values}) as v(applicant_id, reg_no, centre_code, centre_name, district, shift, seat_no, allocation_version)
          on conflict (applicant_id) do update set
            centre_code = excluded.centre_code, centre_name = excluded.centre_name, district = excluded.district,
            shift = excluded.shift, seat_no = excluded.seat_no, allocation_version = excluded.allocation_version, updated_at = now()
          where query.admit_view.allocation_version <= excluded.allocation_version`);
      }
    },
  },
  'exam.seat_reallocated': {
    version: 1,
    handle: async (tx, d: { applicantId: string; regNo: string; centreCode: string; centreName: string; district: number; shift: number; seatNo: number; version: number }) => {
      await tx
        .insert(admitView)
        .values({ applicantId: d.applicantId, regNo: d.regNo, centreCode: d.centreCode, centreName: d.centreName, district: d.district, shift: d.shift, seatNo: d.seatNo, allocationVersion: d.version })
        .onConflictDoUpdate({
          target: admitView.applicantId,
          set: { centreCode: d.centreCode, centreName: d.centreName, district: d.district, shift: d.shift, seatNo: d.seatNo, allocationVersion: d.version, updatedAt: new Date() },
          setWhere: lt(admitView.allocationVersion, d.version),
        });
    },
  },
  'exam.admit_card_run_started': {
    version: 1,
    handle: async (tx, d: { runId: string; total: number }) => {
      await tx.insert(cardRuns).values({ runId: d.runId, total: d.total }).onConflictDoNothing();
      await tx
        .update(admitView)
        .set({ cardStatus: 'queued', runId: d.runId, updatedAt: new Date() })
        .where(and(eq(admitView.cardStatus, 'none'), sql`${admitView.shift} is not null`));
    },
  },
  'exam.admit_cards_issued': {
    version: 1,
    handle: async (tx, d: { runId: string | null; cards: IssuedCard[] }) => {
      if (!d.cards.length) return;
      await tx
        .insert(cardRegistry)
        .values(d.cards.map((c) => ({ cardId: c.cardId, applicantId: c.applicantId, regNo: c.regNo, centreCode: c.centreCode, centreName: c.centreName, shift: c.shift, status: 'valid', issuedAt: new Date() })))
        .onConflictDoNothing();
      for (const c of d.cards) {
        // A revoke for this card may have arrived first (out of order).
        const [reg] = await tx.select().from(cardRegistry).where(eq(cardRegistry.cardId, c.cardId));
        if (reg.status !== 'valid') continue;
        await tx
          .insert(admitView)
          .values({ applicantId: c.applicantId, regNo: c.regNo, centreCode: c.centreCode, centreName: c.centreName, district: c.district, shift: c.shift, seatNo: c.seatNo, allocationVersion: c.allocationVersion, cardStatus: 'ready', cardId: c.cardId, fileKey: c.fileKey })
          .onConflictDoUpdate({
            target: admitView.applicantId,
            set: { centreCode: c.centreCode, centreName: c.centreName, district: c.district, shift: c.shift, seatNo: c.seatNo, allocationVersion: c.allocationVersion, cardStatus: 'ready', cardId: c.cardId, fileKey: c.fileKey, updatedAt: new Date() },
            setWhere: lte(admitView.allocationVersion, c.allocationVersion),
          });
      }
      if (d.runId) {
        await tx.update(cardRuns).set({ issued: sql`${cardRuns.issued} + ${d.cards.length}` }).where(eq(cardRuns.runId, d.runId));
      }
    },
  },
  'exam.admit_card_revoked': {
    version: 1,
    handle: async (tx, d: { cardId: string; applicantId: string; reason: string }) => {
      // Upsert: the revoke can arrive before the issue event.
      const [v] = await tx.select().from(admitView).where(eq(admitView.applicantId, d.applicantId));
      await tx
        .insert(cardRegistry)
        .values({ cardId: d.cardId, applicantId: d.applicantId, regNo: v?.regNo ?? '', centreCode: v?.centreCode ?? '', centreName: v?.centreName ?? '', shift: v?.shift ?? 0, status: 'revoked', reason: d.reason, revokedAt: new Date() })
        .onConflictDoUpdate({ target: cardRegistry.cardId, set: { status: 'revoked', reason: d.reason, revokedAt: new Date() } });
      await tx
        .update(admitView)
        .set({ cardStatus: 'replaced', cardId: null, fileKey: null, updatedAt: new Date() })
        .where(and(eq(admitView.applicantId, d.applicantId), eq(admitView.cardId, d.cardId)));
    },
  },
  'evaluation.result_revision_scheduled': {
    version: 1,
    handle: (tx, d) => stageRevision(tx, d),
  },
};

// Live handlers: log the event (our history), then project it.
const handlers: HandlerMap = Object.fromEntries(
  Object.entries(projections).map(([type, h]) => [
    type,
    {
      ...h,
      handle: async (tx: Tx, data: unknown, env: EventEnvelope) => {
        await tx.insert(eventLog).values({ eventId: env.id, type: env.type, envelope: env }).onConflictDoNothing();
        await h!.handle(tx, data, env);
      },
    },
  ]),
);

// Throw the read models away and replay history.
async function rebuildReadModels() {
  const started = Date.now();
  let replayed = 0;
  await db.transaction(async (tx) => {
    await tx.execute(sql`truncate query.candidates, query.admit_view, query.card_registry, query.card_runs, query.revisions, query.results`);
    let after = 0;
    for (;;) {
      const page = await tx.select().from(eventLog).where(sql`${eventLog.seq} > ${after}`).orderBy(asc(eventLog.seq)).limit(500);
      if (!page.length) break;
      for (const row of page) {
        const env = row.envelope as EventEnvelope;
        const h = projections[env.type as EventType];
        if (h) await h.handle(tx, readEvent(env, h.version, h.knownVersions), env);
        replayed++;
      }
      after = page[page.length - 1].seq;
    }
  });
  await clearResultCache();
  logger.info({ replayed, ms: Date.now() - started }, 'read models rebuilt');
  return { replayed, ms: Date.now() - started };
}

// ---------------------------------------------------------------------------
// Result lookups: the hot path on result day.
// ---------------------------------------------------------------------------

let revisionCache: { at: number; rows: (typeof revisions.$inferSelect)[] } = { at: 0, rows: [] };

async function allRevisions() {
  if (Date.now() - revisionCache.at > 1000) {
    revisionCache = { at: Date.now(), rows: await db.select().from(revisions).orderBy(asc(revisions.revisionNo)) };
  }
  return revisionCache.rows;
}

// Published = the announced minute has passed, by the system clock. Checked
// on every request, so the switch happens at the same instant for everyone
// and nothing is visible a moment early.
async function publishedRevisions() {
  const now = clock.nowMs();
  const all = await allRevisions();
  return { published: all.filter((r) => r.publishAt.getTime() <= now), upcoming: all.find((r) => r.publishAt.getTime() > now) };
}

async function clearResultCache() {
  const keys = await redis().keys('ph:res:*');
  if (keys.length) await redis().del(...keys);
  revisionCache = { at: 0, rows: [] };
}

async function resultFor(applicantId: string) {
  const { published, upcoming } = await publishedRevisions();
  if (!published.length) {
    throw new HttpError(404, 'Results have not been published yet', 'not_published', upcoming ? { publishAt: upcoming.publishAt } : undefined);
  }
  const latest = published[published.length - 1];
  const cacheKey = `ph:res:${latest.revisionNo}:${applicantId}`;
  const cached = await redis().get(cacheKey).catch(() => null);
  if (cached) return JSON.parse(cached);

  const rows = await db
    .select({ revisionNo: results.revisionNo, entry: results.entry })
    .from(results)
    .where(and(eq(results.applicantId, applicantId), inArray(results.revisionNo, published.map((p) => p.revisionNo))))
    .orderBy(asc(results.revisionNo));
  const byRev = new Map(published.map((p) => [p.revisionNo, p]));
  const current = rows.find((r) => r.revisionNo === latest.revisionNo);
  const body = {
    revisionNo: latest.revisionNo,
    publishedAt: latest.publishAt,
    result: current ? current.entry : null,
    status: current ? 'ranked' : 'not_in_merit_list',
    history: rows.map((r) => {
      const rev = byRev.get(r.revisionNo)!;
      const e = r.entry as any;
      return { revisionNo: r.revisionNo, publishedAt: rev.publishAt, reason: rev.reason, isCorrection: rev.isCorrection, raw: e.raw, normalised: e.normalised, rank: e.rank, selected: e.selected, departmentCode: e.departmentCode, changed: e.changed };
    }),
    // Shown to explain normalisation (public statistics, no personal data).
    normalisation: (latest.header as any)?.params ?? null,
  };
  await redis().set(cacheKey, JSON.stringify(body), 'EX', 600).catch(() => undefined);
  return body;
}

// ---------------------------------------------------------------------------
// Invariants
// ---------------------------------------------------------------------------

async function invariants(): Promise<InvariantResult[]> {
  const out: InvariantResult[] = [];
  const revs = await db.select().from(revisions).orderBy(asc(revisions.revisionNo));
  const bad: unknown[] = [];
  for (const r of revs) {
    const rows = await db.select().from(results).where(eq(results.revisionNo, r.revisionNo));
    const sum = meritChecksum(
      rows.map((x) => ({ applicantId: x.applicantId, rank: x.rank, quarters: Math.round((x.entry as any).raw * 4), normalised: x.normalised, selected: x.selected, departmentCode: x.departmentCode })),
    );
    if (sum !== r.checksum) bad.push({ revisionNo: r.revisionNo, expected: r.checksum, actual: sum });
  }
  out.push({ id: 'I7.read_model_faithful', description: 'Served merit lists match the published checksums', ok: bad.length === 0, detail: bad });

  const staleQr = (
    await db.execute(sql`
      select v.applicant_id from query.admit_view v join query.card_registry c on c.card_id = v.card_id
      where v.card_status = 'ready' and c.status <> 'valid' limit 20`)
  ).rows;
  out.push({ id: 'I8.qr_reflects_revocation', description: 'No candidate is shown a revoked card as their current card', ok: staleQr.length === 0, detail: staleQr });
  return out;
}

// ---------------------------------------------------------------------------

const definition: ServiceDefinition = {
  name: 'query',
  db,
  migrationsFolder: path.join(import.meta.dirname, 'migrations'),
  outbox,
  inbox,
  queues: [],
  handlers,
  invariants,
  onReset: clearResultCache,

  routes: (r) => {
    // ---- public result lookup (registration number + date of birth) ----
    r.get('/results/:regNo', async (req, res) => {
      const dob = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).safeParse(req.query.dob);
      if (!dob.success) throw badRequest('dob=YYYY-MM-DD is required');
      const [c] = await db.select().from(candidates).where(eq(candidates.regNo, String(req.params.regNo).toUpperCase()));
      // Same answer for "no such candidate" and "wrong date of birth".
      if (!c || c.dob !== dob.data) throw notFound('No result for that registration number and date of birth');
      res.setHeader('cache-control', 'private, max-age=30');
      res.json({ regNo: c.regNo, name: c.name, ...(await resultFor(c.applicantId)) });
    });

    r.get('/results-status', async (_req, res) => {
      const { published, upcoming } = await publishedRevisions();
      res.json({
        now: clock.now(),
        published: published.map((p) => ({ revisionNo: p.revisionNo, publishedAt: p.publishAt, reason: p.reason, isCorrection: p.isCorrection })),
        next: upcoming ? { publishAt: upcoming.publishAt } : null,
      });
    });

    r.get('/me/result', requireRole('candidate'), async (req, res) => {
      const id = candidateId(req);
      const [c] = await db.select().from(candidates).where(eq(candidates.applicantId, id));
      res.json({ regNo: c?.regNo, name: c?.name, ...(await resultFor(id)) });
    });

    // ---- admit cards ----
    r.get('/me/admit-card', requireRole('candidate'), async (req, res) => {
      const [v] = await db.select().from(admitView).where(eq(admitView.applicantId, candidateId(req)));
      if (!v) throw notFound('Your application is still being processed');
      let progress = null;
      if (v.cardStatus === 'queued' && v.runId) {
        const [run] = await db.select().from(cardRuns).where(eq(cardRuns.runId, v.runId));
        if (run) progress = { issued: run.issued, total: run.total };
      }
      const messages: Record<string, string> = {
        none: v.shift ? 'Your seat is allocated. Admit cards have not been released yet.' : 'Seats have not been allocated yet.',
        queued: 'Admit cards are being generated. Yours is in the queue.',
        ready: 'Your admit card is ready to download.',
        replaced: 'Your admit card was replaced (seat or photo changed). The new one is being generated now.',
      };
      res.json({
        status: v.cardStatus,
        message: messages[v.cardStatus],
        regNo: v.regNo,
        centre: v.centreCode ? { code: v.centreCode, name: v.centreName, district: v.district } : null,
        shift: v.shift,
        seatNo: v.seatNo,
        cardId: v.cardId,
        progress,
        updatedAt: v.updatedAt,
      });
    });

    r.get('/me/admit-card/download', requireRole('candidate'), async (req, res) => {
      const [v] = await db.select().from(admitView).where(eq(admitView.applicantId, candidateId(req)));
      if (!v || v.cardStatus !== 'ready' || !v.fileKey) throw notFound('Your admit card is not ready yet');
      res.type('application/pdf').setHeader('content-disposition', `inline; filename="admit-card-${v.regNo}.pdf"`);
      res.send(await getObject(v.fileKey));
    });

    // ---- QR verification: anyone, no personal details ----
    r.get('/verify/:cardId', async (req, res) => {
      const id = z.string().uuid().safeParse(req.params.cardId);
      if (!id.success) throw notFound('Unknown card');
      const [c] = await db.select().from(cardRegistry).where(eq(cardRegistry.cardId, id.data));
      if (!c) throw notFound('Unknown card');
      res.json({
        cardId: c.cardId,
        valid: c.status === 'valid',
        status: c.status === 'valid' ? 'VALID' : 'INVALID',
        reason: c.status === 'valid' ? null : c.reason,
        regNo: c.regNo,
        centre: c.centreCode ? `${c.centreName} (${c.centreCode})` : null,
        shift: c.shift || null,
      });
    });

    // ---- departments: their selections (pull; push goes via notification) ----
    r.get('/departments/me/selection', requireRole('department'), async (req, res) => {
      const code = req.user!.departmentCode!;
      const { published } = await publishedRevisions();
      if (!published.length) throw new HttpError(404, 'No published result yet', 'not_published');
      const latest = published[published.length - 1];
      const rows = await db
        .select({ regNo: results.regNo, rank: results.rank, normalised: results.normalised })
        .from(results)
        .where(and(eq(results.revisionNo, latest.revisionNo), eq(results.departmentCode, code), eq(results.selected, true)))
        .orderBy(asc(results.rank));
      res.json({
        department: code,
        revisionNo: latest.revisionNo,
        publishedAt: latest.publishAt,
        reason: latest.reason,
        revisions: published.map((p) => ({ revisionNo: p.revisionNo, publishedAt: p.publishAt, reason: p.reason, affectedThisDepartment: p.departmentsAffected.includes(code) })),
        selected: rows,
      });
    });

    // ---- helpdesk ----
    r.get('/helpdesk/candidates/:regNo', requireRole('helpdesk'), async (req, res) => {
      const [c] = await db.select().from(candidates).where(eq(candidates.regNo, String(req.params.regNo).toUpperCase()));
      if (!c) throw notFound();
      const [v] = await db.select().from(admitView).where(eq(admitView.applicantId, c.applicantId));
      const cards = await db.select().from(cardRegistry).where(eq(cardRegistry.applicantId, c.applicantId));
      let result = null;
      try {
        result = await resultFor(c.applicantId);
      } catch {
        result = null;
      }
      // Date of birth is shown so the helpdesk can confirm the caller's identity.
      res.json({ regNo: c.regNo, name: c.name, dob: c.dob, admitCard: v ?? null, cards, result });
    });

    // ---- admin ----
    const admin = requireRole('admin');
    r.get('/merit', requireRole('admin', 'controller'), async (req, res) => {
      const { published } = await publishedRevisions();
      if (!published.length) throw new HttpError(404, 'No published result yet', 'not_published');
      const revNo = Number(req.query.revision ?? published[published.length - 1].revisionNo);
      if (!published.some((p) => p.revisionNo === revNo)) throw forbidden('That revision is not published');
      const offset = Number(req.query.offset ?? 0);
      const limit = Math.min(Number(req.query.limit ?? 100), 1000);
      const rows = await db
        .select({ rank: results.rank, regNo: results.regNo, normalised: results.normalised, selected: results.selected, departmentCode: results.departmentCode })
        .from(results)
        .where(eq(results.revisionNo, revNo))
        .orderBy(asc(results.rank))
        .offset(offset)
        .limit(limit);
      res.json({ revisionNo: revNo, rows });
    });
    r.get('/admin/alerts', requireRole('admin', 'controller'), async (_req, res) => {
      res.json(await recentAlerts(200));
    });
    r.post('/admin/rebuild', admin, async (_req, res) => {
      res.json(await rebuildReadModels());
    });
    r.get('/admin/overview', requireRole('admin', 'controller', 'helpdesk'), async (_req, res) => {
      const [o] = (
        await db.execute(sql`
          select (select count(*)::int from query.candidates) as candidates,
                 (select count(*)::int from query.admit_view where shift is not null) as seated,
                 (select count(*)::int from query.admit_view where card_status = 'ready') as cards_ready,
                 (select count(*)::int from query.card_registry where status = 'revoked') as cards_revoked,
                 (select count(*)::int from query.event_log) as events_seen`)
      ).rows;
      res.json({ ...o, revisions: await allRevisions(), now: clock.now() });
    });

    r.post('/admin/chaos', admin, async (req, res) => {
      if (!config.allowTestEndpoints) throw forbidden('Test endpoints are disabled');
      const b = z.object({ queue: z.string(), crashes: z.number().int().min(0).max(20), afterMs: z.number().int().min(0).max(60_000) }).parse(req.body);
      await armChaos(b.queue, b.crashes, b.afterMs);
      res.json(b);
    });

    // ---- the system clock (tests move it; production leaves it alone) ----
    r.get('/clock', (_req, res) => {
      res.json({ now: clock.now() });
    });
    r.post('/clock', admin, async (req, res) => {
      if (!config.allowTestEndpoints) throw forbidden('Test endpoints are disabled');
      const body = z.object({ at: z.string().datetime().optional(), advanceMs: z.number().optional(), reset: z.boolean().optional() }).parse(req.body);
      if (body.reset) await clock.reset();
      else if (body.at) await clock.set(body.at);
      else if (body.advanceMs) await clock.advance(body.advanceMs);
      res.json({ now: clock.now() });
    });
  },
};

export default definition;
