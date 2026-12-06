import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import express from 'express';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { candidateId, requireRole } from '../../common/auth';
import { config } from '../../common/config';
import type { Tx } from '../../common/db';
import { forbidden, notFound } from '../../common/errors';
import type { ApplicantV1, ApplicantV2 } from '../../common/events';
import { enqueue, startWorker } from '../../common/queues';
import { getObject } from '../../common/s3';
import type { InvariantResult, ServiceDefinition } from '../../common/service';
import { db, OMR_QUEUE, RESULTS_QUEUE, SCORING_QUEUE } from './context';
import { applyAttendance, batchStatus, claimNextForReview, openBatch, readUploadedSheet, receiveSheet, submitReview } from './ingest';
import { fileObjection, keyInput, latestKey, objectionPaid, publishKey, scoreChunk, validateAnswers } from './keys';
import { listRevisions, onRunCompleted, prepareRevision, publicationGate, rebuildMerit, type PrepareRequest } from './results';
import { answerKeys, candidates, inbox, objections, outbox, resultEntries, scoreRuns, sheets } from './schema';

async function upsertCandidates(tx: Tx, list: { applicantId: string; regNo: string; dob: string }[]) {
  if (!list.length) return;
  await tx.insert(candidates).values(list).onConflictDoNothing();
}

// Apply seats from an allocation snapshot. A row only moves forward in
// version, so an older snapshot arriving late changes nothing.
async function applyAllocationSnapshot(tx: Tx, snapshotKey: string) {
  const gz = await getObject(snapshotKey);
  const rl = createInterface({ input: Readable.from(gz).pipe(createGunzip()) });
  let batch: { id: string; shift: number; centre: string; version: number }[] = [];
  let missing = 0;
  const flush = async () => {
    if (!batch.length) return;
    const values = sql.join(batch.map((b) => sql`(${b.id}::uuid, ${b.shift}::int, ${b.centre}::text, ${b.version}::int)`), sql`, `);
    await tx.execute(sql`
      update evaluation.candidates c set shift = v.shift, centre_code = v.centre, allocation_version = v.version
      from (values ${values}) as v(id, shift, centre, version)
      where c.applicant_id = v.id and c.allocation_version <= v.version`);
    const known = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from evaluation.candidates where applicant_id = any(${sql.param(batch.map((b) => b.id))}::uuid[])`);
    missing += batch.length - Number(known.rows[0].n);
    batch = [];
  };
  for await (const line of rl) {
    if (!line) continue;
    const r = JSON.parse(line);
    batch.push({ id: r.applicantId, shift: r.shift, centre: r.centreCode, version: r.version });
    if (batch.length >= 2000) await flush();
  }
  await flush();
  // Registration events for some of these candidates have not arrived yet:
  // fail, roll back, and let the queue retry the whole snapshot later.
  if (missing > 0) throw new Error(`${missing} candidates in allocation snapshot not known yet`);
}

async function invariants(): Promise<InvariantResult[]> {
  const rows = async (q: string) => (await db.execute<Record<string, unknown>>(sql.raw(q))).rows;
  const twoReadSheets = await rows(`
    select applicant_id, shift, count(*)::int as n from evaluation.sheets where status = 'read'
    group by applicant_id, shift having count(*) > 1 limit 20`);
  const doubleScored = await rows(`
    select sheet_id, key_id, count(*)::int from evaluation.scores group by sheet_id, key_id having count(*) > 1 limit 20`);
  const untraceable = await rows(`
    select m.normalisation_version, m.applicant_id from evaluation.marks m
    left join evaluation.sheets s on s.id = m.sheet_id
    left join evaluation.answer_keys k on k.id = m.key_id
    left join evaluation.normalisation_runs n on n.version = m.normalisation_version
    where s.id is null or s.image_key is null or k.id is null or n.version is null limit 20`);
  const nonFinal = await rows(`
    select m.normalisation_version, m.applicant_id from evaluation.marks m
    join evaluation.answer_keys k on k.id = m.key_id where k.stage <> 'final' limit 20`);
  const absentScored = await rows(`
    select e.revision_no, e.applicant_id from evaluation.result_entries e
    join evaluation.attendance a on a.applicant_id = e.applicant_id and a.shift = e.shift
    join evaluation.result_revisions r on r.revision_no = e.revision_no
    where a.status = 'absent' and a.recorded_at < r.created_at limit 20`);
  const revisionGaps = await rows(`
    select revision_no from evaluation.result_revisions r
    where (revision_no > 1 and not exists (select 1 from evaluation.result_revisions p where p.revision_no = r.revision_no - 1))
       or length(trim(reason)) = 0 limit 20`);
  const entriesMismatch = await rows(`
    select r.revision_no, r.entry_count, (select count(*)::int from evaluation.result_entries e where e.revision_no = r.revision_no) as entries
    from evaluation.result_revisions r
    where r.entry_count <> (select count(*) from evaluation.result_entries e where e.revision_no = r.revision_no) limit 20`);
  return [
    { id: 'I4.one_sheet', description: 'At most one counted sheet per candidate per shift', ok: twoReadSheets.length === 0, detail: twoReadSheets },
    { id: 'I4.scored_once', description: 'No sheet scored twice against the same key', ok: doubleScored.length === 0, detail: doubleScored },
    { id: 'I5.traceable', description: 'Every mark traces to a sheet image, key version and normalisation version', ok: untraceable.length === 0, detail: untraceable },
    { id: 'I6.final_key_only', description: 'Published marks only use final answer keys', ok: nonFinal.length === 0, detail: nonFinal },
    { id: 'I6.absent_not_scored', description: 'No candidate known absent at preparation time is in a result', ok: absentScored.length === 0, detail: absentScored },
    { id: 'I7.revisions', description: 'Revisions are numbered without gaps and each has a reason', ok: revisionGaps.length === 0, detail: revisionGaps },
    { id: 'I7.merit_complete', description: 'Every revision has its full merit list (rebuild it if not)', ok: entriesMismatch.length === 0, detail: entriesMismatch },
  ];
}

const definition: ServiceDefinition = {
  name: 'evaluation',
  db,
  migrationsFolder: path.join(import.meta.dirname, 'migrations'),
  outbox,
  inbox,
  queues: [OMR_QUEUE, SCORING_QUEUE, RESULTS_QUEUE],
  invariants,

  handlers: {
    'applicant.registered': {
      version: 2,
      handle: (tx, d: ApplicantV2) => upsertCandidates(tx, [{ applicantId: d.applicantId, regNo: d.regNo, dob: d.dob }]),
    },
    'applicant.registered_batch': {
      version: 1,
      handle: (tx, d: { applicants: ApplicantV1[] }) =>
        upsertCandidates(tx, d.applicants.map((a) => ({ applicantId: a.applicantId, regNo: a.regNo, dob: a.dob }))),
    },
    'exam.allocation_published': {
      version: 1,
      handle: (tx, d: { snapshotKey: string }) => applyAllocationSnapshot(tx, d.snapshotKey),
    },
    'exam.seat_reallocated': {
      version: 1,
      handle: async (tx, d: { applicantId: string; shift: number; centreCode: string; version: number }) => {
        const res = await tx
          .update(candidates)
          .set({ shift: d.shift, centreCode: d.centreCode, allocationVersion: d.version })
          .where(and(eq(candidates.applicantId, d.applicantId), sql`${candidates.allocationVersion} < ${d.version}`))
          .returning();
        if (!res.length) {
          const [c] = await tx.select().from(candidates).where(eq(candidates.applicantId, d.applicantId));
          if (!c) throw new Error(`seat_reallocated for unknown applicant ${d.applicantId}, will retry`);
        }
      },
    },
    'exam.attendance_recorded': {
      version: 1,
      handle: async (tx, d: { applicantId: string; shift: number; status: 'present' | 'absent'; recordedAt: string }) => {
        await applyAttendance(tx, d);
      },
    },
    'payment.objection_fee_paid': {
      version: 1,
      handle: (tx, d: { objectionId: string; paymentId: string }) => objectionPaid(tx, d.objectionId, d.paymentId),
    },
  },

  workers: {
    omr: () => startWorker<{ sheetId: string }>(OMR_QUEUE, ({ sheetId }) => readUploadedSheet(sheetId), { concurrency: 8 }),
    scoring: () => startWorker<{ runId: string; chunkNo: number }>(SCORING_QUEUE, ({ runId, chunkNo }) => scoreChunk(runId, chunkNo), { concurrency: 4 }),
    results: () =>
      startWorker<{ runId?: string } & Partial<PrepareRequest>>(
        RESULTS_QUEUE,
        async (input, job) => {
          if (job.name === 'run-completed') return onRunCompleted(input.runId!);
          return prepareRevision(input as PrepareRequest);
        },
        { concurrency: 1, lockDurationMs: 120_000 },
      ),
  },

  routes: (r) => {
    const hub = requireRole('hub');
    const hubId = (req: express.Request) => req.user!.hubId ?? (req.user!.role === 'admin' ? 'HUB-ADMIN' : '');

    // ---- scanning hubs ----
    r.put('/scan/batches/:batchRef', hub, async (req, res) => {
      const { declaredCount } = z.object({ declaredCount: z.number().int().min(1).max(100_000) }).parse(req.body);
      res.json(await openBatch(hubId(req), String(req.params.batchRef), declaredCount));
    });
    r.get('/scan/batches/:batchRef', hub, async (req, res) => {
      res.json(await batchStatus(hubId(req), String(req.params.batchRef)));
    });
    r.put(
      '/scan/batches/:batchRef/sheets/:sheetId',
      hub,
      express.raw({ type: ['image/svg+xml', 'application/octet-stream'], limit: '2mb' }),
      async (req, res) => {
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        res.json(await receiveSheet(hubId(req), String(req.params.batchRef), String(req.params.sheetId), body, req.header('x-content-sha256')));
      },
    );

    // ---- manual review ----
    const reviewer = requireRole('reviewer');
    r.post('/review/claim', reviewer, async (req, res) => {
      const next = await claimNextForReview(req.user!.sub);
      if (!next) {
        res.status(204).end();
        return;
      }
      res.json(next);
    });
    r.get('/review/sheets/:id/image', reviewer, async (req, res) => {
      const [s] = await db.select().from(sheets).where(eq(sheets.id, String(req.params.id)));
      if (!s) throw notFound();
      res.type('image/svg+xml').send(await getObject(s.imageKey));
    });
    r.post('/review/sheets/:id', reviewer, async (req, res) => {
      const body = z.object({ regNo: z.string(), answers: z.array(z.string().nullable()) }).parse(req.body);
      res.json(await submitReview(String(req.params.id), req.user!.sub, body.regNo, validateAnswers(body.answers)));
    });
    r.get('/review/stats', requireRole('reviewer', 'controller'), async (_req, res) => {
      const rows = await db.execute(sql`select status, count(*)::int as n from evaluation.sheets group by status order by status`);
      res.json(Object.fromEntries(rows.rows.map((x: any) => [x.status, x.n])));
    });

    // ---- answer keys (keys are public documents once published) ----
    r.post('/keys', requireRole('expert'), async (req, res) => {
      res.status(201).json(await publishKey(keyInput.parse(req.body)));
    });
    r.get('/keys', async (_req, res) => {
      const rows = await db
        .select({ id: answerKeys.id, shift: answerKeys.shift, version: answerKeys.version, stage: answerKeys.stage, reason: answerKeys.reason, createdAt: answerKeys.createdAt })
        .from(answerKeys)
        .orderBy(answerKeys.shift, answerKeys.version);
      res.json(rows);
    });
    r.get('/keys/:id', async (req, res) => {
      const [k] = await db.select().from(answerKeys).where(eq(answerKeys.id, Number(req.params.id)));
      if (!k) throw notFound();
      res.json(k);
    });
    r.get('/score-runs', requireRole('expert', 'controller'), async (_req, res) => {
      res.json(await db.select().from(scoreRuns).orderBy(desc(scoreRuns.createdAt)).limit(30));
    });

    // ---- candidates: own responses and objections ----
    r.get('/me/responses', requireRole('candidate'), async (req, res) => {
      const id = candidateId(req);
      const [s] = await db.select().from(sheets).where(and(eq(sheets.applicantId, id), eq(sheets.status, 'read')));
      if (!s) throw notFound('Your answer sheet has not been processed yet');
      const prov = await latestKey(db, s.shift!, 'provisional');
      const fin = await latestKey(db, s.shift!, 'final');
      res.json({
        sheetId: s.id,
        shift: s.shift,
        answers: s.answers,
        provisionalKey: prov ? { version: prov.version, items: prov.items } : null,
        objectionsOpen: !!prov && !fin,
      });
    });
    r.get('/me/sheet-image', requireRole('candidate'), async (req, res) => {
      const [s] = await db.select().from(sheets).where(eq(sheets.applicantId, candidateId(req)));
      if (!s) throw notFound();
      res.type('image/svg+xml').send(await getObject(s.imageKey));
    });
    r.post('/objections', requireRole('candidate'), async (req, res) => {
      const body = z.object({ questionNo: z.number().int().min(1).max(150), claimedAnswer: z.enum(['A', 'B', 'C', 'D']) }).parse(req.body);
      res.status(201).json(await fileObjection(candidateId(req), body.questionNo, body.claimedAnswer));
    });
    r.get('/me/objections', requireRole('candidate'), async (req, res) => {
      res.json(await db.select().from(objections).where(eq(objections.applicantId, candidateId(req))).orderBy(objections.createdAt));
    });
    r.get('/objections/summary', requireRole('expert', 'finance'), async (_req, res) => {
      const rows = await db.execute(sql`
        select shift, question_no, status, count(*)::int as n from evaluation.objections
        group by shift, question_no, status order by shift, question_no`);
      res.json(rows.rows);
    });

    // ---- results ----
    const admin = requireRole('admin');
    r.get('/results/gate', admin, async (_req, res) => {
      const g = await publicationGate();
      res.json({ ok: g.ok, issues: g.issues, finalKeys: Object.fromEntries(Object.entries(g.finalKeys).map(([s, k]) => [s, k.version])) });
    });
    r.post('/results/prepare', admin, async (req, res) => {
      const body = z
        .object({
          publishAt: z.string().datetime(),
          reason: z.string().min(3),
          // test-only: stage a wrong normalisation for one shift
          fault: z.object({ shift: z.number().int().min(1).max(3), meanOffset: z.number() }).optional(),
        })
        .parse(req.body);
      if (body.fault && !config.allowTestEndpoints) throw forbidden('Fault injection is disabled');
      const requestId = randomUUID();
      await enqueue(RESULTS_QUEUE, 'prepare', { requestId, ...body }, { jobId: `prepare-${requestId}`, attempts: 3 });
      res.status(202).json({ requestId });
    });
    r.get('/results/revisions', admin, async (_req, res) => {
      res.json(await listRevisions());
    });
    r.get('/results/requests/:requestId', admin, async (req, res) => {
      const all = await listRevisions();
      const found = all.find((x) => x.requestId === req.params.requestId);
      res.json(found ? { status: 'prepared', revision: found } : { status: 'pending' });
    });

    // ---- merit list repair (scenario 18) ----
    r.delete('/admin/merit/:revisionNo', admin, async (req, res) => {
      if (!config.allowTestEndpoints) throw forbidden('Test endpoints are disabled');
      const n = Number(req.params.revisionNo);
      const deleted = await db.delete(resultEntries).where(eq(resultEntries.revisionNo, n)).returning({ id: resultEntries.applicantId });
      res.json({ revisionNo: n, deleted: deleted.length });
    });
    r.post('/admin/merit/:revisionNo/rebuild', admin, async (req, res) => {
      res.json(await rebuildMerit(Number(req.params.revisionNo)));
    });

    r.get('/admin/summary', requireRole('admin', 'controller', 'expert'), async (_req, res) => {
      const sheetsByStatus = await db.execute(sql`select status, count(*)::int as n from evaluation.sheets group by status`);
      const runs = await db.execute(sql`select status, count(*)::int as n from evaluation.score_runs group by status`);
      const objs = await db.execute(sql`select status, count(*)::int as n from evaluation.objections group by status`);
      res.json({
        sheets: Object.fromEntries(sheetsByStatus.rows.map((x: any) => [x.status, x.n])),
        scoreRuns: Object.fromEntries(runs.rows.map((x: any) => [x.status, x.n])),
        objections: Object.fromEntries(objs.rows.map((x: any) => [x.status, x.n])),
        revisions: await listRevisions(),
      });
    });
  },
};

export default definition;
