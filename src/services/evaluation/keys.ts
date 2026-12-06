import { randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../common/db';
import { badRequest, conflict } from '../../common/errors';
import { logger } from '../../common/logger';
import { FEES, OPTIONS, QUESTIONS_PER_PAPER } from '../../common/reference';
import { box, db, RESULTS_QUEUE, SCORING_CHUNK, SCORING_QUEUE } from './context';
import { answerKeys, candidates, objections, scoreRunChunks, scoreRuns, scores } from './schema';
import { scoreSheet, type KeyItem } from './scoring';

export const keyInput = z.object({
  shift: z.number().int().min(1).max(3),
  stage: z.enum(['provisional', 'final']),
  reason: z.string().min(3),
  items: z
    .array(
      z.object({
        q: z.number().int().min(1).max(QUESTIONS_PER_PAPER),
        correct: z.array(z.enum(OPTIONS)).default([]),
        dropped: z.boolean().default(false),
      }),
    )
    .length(QUESTIONS_PER_PAPER)
    .refine((items) => new Set(items.map((i) => i.q)).size === QUESTIONS_PER_PAPER, 'Each question exactly once')
    .refine((items) => items.every((i) => i.dropped || i.correct.length > 0), 'A question needs a correct option unless dropped'),
  // Optional: once this key is scored, carry on and prepare results to go
  // live at this minute (the revised key -> re-score -> re-normalise ->
  // republish saga).
  autoPrepare: z.object({ publishAt: z.string().datetime(), reason: z.string().min(3) }).optional(),
});

export type KeyInput = z.infer<typeof keyInput>;

export async function latestKey(tx: Tx | typeof db, shift: number, stage?: 'provisional' | 'final') {
  const where = stage ? and(eq(answerKeys.shift, shift), eq(answerKeys.stage, stage)) : eq(answerKeys.shift, shift);
  const [k] = await tx.select().from(answerKeys).where(where).orderBy(desc(answerKeys.version)).limit(1);
  return k;
}

// Publish a key version and start scoring every readable sheet of the
// shift against it, in chunks, on the scoring queue.
export async function publishKey(input: KeyInput) {
  const items = [...input.items].sort((a, b) => a.q - b.q);
  return db.transaction(async (tx) => {
    // One key change per shift at a time.
    await tx.execute(sql`select pg_advisory_xact_lock(${9100 + input.shift})`);
    const finalExists = await latestKey(tx, input.shift, 'final');
    if (input.stage === 'provisional' && finalExists) throw conflict('A final key is already published for this shift');
    const prev = await latestKey(tx, input.shift);
    const [key] = await tx
      .insert(answerKeys)
      .values({ shift: input.shift, version: (prev?.version ?? 0) + 1, stage: input.stage, items, reason: input.reason })
      .returning();

    const sheetIds = (
      await tx.execute<{ id: string }>(sql`select id from evaluation.sheets where shift = ${input.shift} and status = 'read' order by id`)
    ).rows.map((r) => r.id);
    const runId = randomUUID();
    const chunks: string[][] = [];
    for (let i = 0; i < sheetIds.length; i += SCORING_CHUNK) chunks.push(sheetIds.slice(i, i + SCORING_CHUNK));

    await tx.insert(scoreRuns).values({
      id: runId,
      shift: input.shift,
      keyId: key.id,
      status: chunks.length ? 'running' : 'completed',
      totalChunks: chunks.length,
      autoPrepare: input.autoPrepare ?? null,
      finishedAt: chunks.length ? null : new Date(),
    });
    for (let i = 0; i < chunks.length; i += 500) {
      await tx.insert(scoreRunChunks).values(chunks.slice(i, i + 500).map((ids, j) => ({ runId, chunkNo: i + j, sheetIds: ids, status: 'pending' })));
    }
    await box.jobs(
      tx,
      SCORING_QUEUE,
      chunks.map((_, n) => ({ jobName: 'chunk', input: { runId, chunkNo: n }, opts: { jobId: `score-${runId}-${n}` } })),
    );
    if (!chunks.length) await box.job(tx, RESULTS_QUEUE, 'run-completed', { runId }, { jobId: `runc-${runId}` });

    let decided = 0;
    if (input.stage === 'final') decided = await decideObjections(tx, input.shift, key.items);

    logger.info({ shift: input.shift, version: key.version, stage: key.stage, sheets: sheetIds.length, runId }, 'answer key published');
    return { keyId: key.id, version: key.version, stage: key.stage, runId, sheetsToScore: sheetIds.length, chunks: chunks.length, objectionsDecided: decided };
  });
}

// One chunk of a scoring run, in one transaction. A worker that dies
// half-way leaves nothing behind and the chunk is simply done again; a chunk
// that already finished is skipped. Scores are keyed (sheet, key), so a
// sheet is never scored twice for the same key (scenario 11).
export async function scoreChunk(runId: string, chunkNo: number) {
  return db.transaction(async (tx) => {
    const [chunk] = await tx
      .select()
      .from(scoreRunChunks)
      .where(and(eq(scoreRunChunks.runId, runId), eq(scoreRunChunks.chunkNo, chunkNo)))
      .for('update');
    if (!chunk || chunk.status === 'done') return 'already_done';
    const [run] = await tx.select().from(scoreRuns).where(eq(scoreRuns.id, runId));
    const [key] = await tx.select().from(answerKeys).where(eq(answerKeys.id, run.keyId));
    const rows = (
      await tx.execute<{ id: string; answers: (string | null)[] }>(
        sql`select id, answers from evaluation.sheets where id = any(${sql.param(chunk.sheetIds)}::text[]) and status = 'read'`,
      )
    ).rows;
    if (rows.length) {
      await tx
        .insert(scores)
        .values(rows.map((r) => ({ sheetId: r.id, keyId: key.id, runId, ...scoreSheet(r.answers, key.items) })))
        .onConflictDoNothing();
    }
    await tx
      .update(scoreRunChunks)
      .set({ status: 'done', doneAt: new Date() })
      .where(and(eq(scoreRunChunks.runId, runId), eq(scoreRunChunks.chunkNo, chunkNo)));
    const [updated] = await tx
      .update(scoreRuns)
      .set({ doneChunks: sql`${scoreRuns.doneChunks} + 1` })
      .where(eq(scoreRuns.id, runId))
      .returning();
    if (updated.doneChunks >= updated.totalChunks) {
      await tx.update(scoreRuns).set({ status: 'completed', finishedAt: new Date() }).where(eq(scoreRuns.id, runId));
      await box.job(tx, RESULTS_QUEUE, 'run-completed', { runId }, { jobId: `runc-${runId}` });
    }
    return { scored: rows.length };
  });
}

// ---------------------------------------------------------------------------
// Objections (Rs 100 per question, refunded if upheld)
// ---------------------------------------------------------------------------

export async function fileObjection(applicantId: string, questionNo: number, claimedAnswer: string) {
  const [cand] = await db.select().from(candidates).where(eq(candidates.applicantId, applicantId));
  if (!cand?.shift) throw conflict('You do not have an exam shift on record');
  const prov = await latestKey(db, cand.shift, 'provisional');
  if (!prov) throw conflict('The provisional answer key has not been published yet');
  if (await latestKey(db, cand.shift, 'final')) throw conflict('The objection window has closed');
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(objections)
      .values({ id: randomUUID(), applicantId, shift: cand.shift!, questionNo, claimedAnswer, status: 'awaiting_payment' })
      .onConflictDoNothing()
      .returning();
    if (!row) throw conflict('You already objected to this question');
    await box.event(tx, 'evaluation.objection_created', { objectionId: row.id, applicantId, amount: FEES.objectionPerQuestion });
    return { objectionId: row.id, status: row.status, amount: FEES.objectionPerQuestion };
  });
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

// An objection is upheld when the final key for that question differs from
// the provisional key the candidate objected to, and either the question was
// dropped or the answer they claimed is now accepted.
export function objectionUpheld(claimed: string, provisional: KeyItem | undefined, final: KeyItem) {
  if (!provisional) return { upheld: false, reason: 'No provisional key on record' };
  if (final.dropped && !provisional.dropped) return { upheld: true, reason: 'Question dropped in the final key' };
  if (!sameSet(provisional.correct, final.correct) && final.correct.includes(claimed)) {
    return { upheld: true, reason: `Final key accepts ${final.correct.join('/')}` };
  }
  return { upheld: false, reason: `Final key keeps ${final.correct.join('/') || 'the question dropped'}` };
}

async function decideOne(tx: Tx, o: typeof objections.$inferSelect, prov: KeyItem | undefined, fin: KeyItem) {
  const verdict = objectionUpheld(o.claimedAnswer, prov, fin);
  const [done] = await tx
    .update(objections)
    .set({ status: verdict.upheld ? 'upheld' : 'rejected', decisionReason: verdict.reason, decidedAt: new Date() })
    .where(and(eq(objections.id, o.id), eq(objections.status, 'filed')))
    .returning();
  if (!done) return false;
  await box.event(tx, 'evaluation.objection_decided', {
    objectionId: o.id,
    applicantId: o.applicantId,
    upheld: verdict.upheld,
    shift: o.shift,
    questionNo: o.questionNo,
    reason: verdict.reason,
  });
  return true;
}

// Publishing the final key decides every filed objection for that shift.
export async function decideObjections(tx: Tx, shift: number, finalItems: KeyItem[]) {
  const prov = await latestKey(tx, shift, 'provisional');
  const provByQ = new Map((prov?.items ?? []).map((i) => [i.q, i]));
  const finByQ = new Map(finalItems.map((i) => [i.q, i]));
  const filed = await tx.select().from(objections).where(and(eq(objections.shift, shift), eq(objections.status, 'filed')));
  let n = 0;
  for (const o of filed) {
    if (await decideOne(tx, o, provByQ.get(o.questionNo), finByQ.get(o.questionNo)!)) n++;
  }
  return n;
}

// Fee captured: the objection is filed. If the final key is already out
// (payment confirmed late), decide it straight away by the same rule.
export async function objectionPaid(tx: Tx, objectionId: string, paymentId: string) {
  const [o] = await tx
    .update(objections)
    .set({ status: 'filed', paymentId })
    .where(and(eq(objections.id, objectionId), eq(objections.status, 'awaiting_payment')))
    .returning();
  if (!o) {
    const [exists] = await tx.select({ id: objections.id }).from(objections).where(eq(objections.id, objectionId));
    if (!exists) throw new Error(`objection ${objectionId} not found yet, will retry`);
    return;
  }
  const fin = await latestKey(tx, o.shift, 'final');
  if (fin) {
    const prov = await latestKey(tx, o.shift, 'provisional');
    await decideOne(tx, o, prov?.items.find((i) => i.q === o.questionNo), fin.items.find((i) => i.q === o.questionNo)!);
  }
}

export function validateAnswers(answers: unknown): (string | null)[] {
  const parsed = z
    .array(z.string().regex(/^[A-D]{1,4}$/).nullable())
    .length(QUESTIONS_PER_PAPER)
    .safeParse(answers);
  if (!parsed.success) throw badRequest(`answers must be ${QUESTIONS_PER_PAPER} entries of null or option letters`);
  return parsed.data;
}

