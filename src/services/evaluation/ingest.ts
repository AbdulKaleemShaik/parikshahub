import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { and, eq, ne, sql } from 'drizzle-orm';
import { raiseAlert } from '../../common/alerts';
import type { Tx } from '../../common/db';
import { badRequest, conflict, notFound } from '../../common/errors';
import { logger } from '../../common/logger';
import { CorruptSheetError, readSheet } from '../../common/omrSheet';
import { getObject, putObject } from '../../common/s3';
import { box, db, OMR_QUEUE } from './context';
import { answerKeys, attendance, batches, candidates, scores, sheets } from './schema';
import { scoreSheet } from './scoring';

// ---------------------------------------------------------------------------
// Upload protocol (docs/openapi.yaml, "Scanning"):
//   1. PUT  /scan/batches/{batchRef}               declare the batch (idempotent)
//   2. GET  /scan/batches/{batchRef}               which sheets have arrived
//   3. PUT  /scan/batches/{batchRef}/sheets/{id}   one image, with its SHA-256
// A broken connection loses at most the sheet in flight; the hub asks (2)
// and sends the rest. Sending a sheet again is harmless.
// ---------------------------------------------------------------------------

export async function openBatch(hubId: string, batchRef: string, declaredCount: number) {
  await db.insert(batches).values({ id: randomUUID(), hubId, batchRef, declaredCount }).onConflictDoNothing();
  return batchStatus(hubId, batchRef);
}

export async function batchStatus(hubId: string, batchRef: string) {
  const [batch] = await db.select().from(batches).where(and(eq(batches.hubId, hubId), eq(batches.batchRef, batchRef)));
  if (!batch) throw notFound('Unknown batch; declare it first');
  const rows = await db.select({ id: sheets.id }).from(sheets).where(eq(sheets.batchId, batch.id));
  return { batchId: batch.id, batchRef, declaredCount: batch.declaredCount, receivedCount: rows.length, received: rows.map((r) => r.id) };
}

export async function receiveSheet(hubId: string, batchRef: string, sheetId: string, body: Buffer, declaredSha?: string) {
  if (!/^[A-Z0-9-]{4,40}$/.test(sheetId)) throw badRequest('Bad sheet barcode');
  const sha = createHash('sha256').update(body).digest('hex');
  if (!declaredSha) throw badRequest('Send the image SHA-256 in X-Content-SHA256');
  if (sha !== declaredSha.toLowerCase()) {
    // Almost always a connection that broke mid-upload. Nothing is stored.
    throw badRequest('Checksum mismatch: the upload was incomplete. Send the sheet again.');
  }
  const [batch] = await db.select().from(batches).where(and(eq(batches.hubId, hubId), eq(batches.batchRef, batchRef)));
  if (!batch) throw notFound('Unknown batch; declare it first');

  const [existing] = await db.select().from(sheets).where(eq(sheets.id, sheetId));
  if (existing) {
    if (existing.sha256 === sha) {
      await db.update(sheets).set({ uploadCount: sql`${sheets.uploadCount} + 1` }).where(eq(sheets.id, sheetId));
      return { sheetId, result: 'duplicate' as const };
    }
    if (existing.status !== 'corrupt') {
      await raiseAlert({
        source: 'evaluation.scan',
        severity: 'warning',
        message: `Sheet ${sheetId} uploaded again with a different image by ${hubId}; kept the first one`,
        ref: sheetId,
      });
      throw conflict('A different image for this sheet was already received');
    }
  }

  // The object key includes the hash, so a different image never overwrites
  // the original.
  const imageKey = `sheets/${sheetId}/${sha}.svg`;
  await putObject(imageKey, body, 'image/svg+xml');

  return db.transaction(async (tx) => {
    if (existing) {
      // Re-scan of a sheet whose first image was corrupt.
      await tx
        .update(sheets)
        .set({ sha256: sha, imageKey, status: 'received', issue: null, uploadCount: sql`${sheets.uploadCount} + 1` })
        .where(and(eq(sheets.id, sheetId), eq(sheets.status, 'corrupt')));
      await box.job(tx, OMR_QUEUE, 'read', { sheetId }, { jobId: `omr-${sheetId}-${sha.slice(0, 12)}` });
      return { sheetId, result: 'replaced' as const };
    }
    const inserted = await tx
      .insert(sheets)
      .values({ id: sheetId, batchId: batch.id, hubId, sha256: sha, imageKey, status: 'received' })
      .onConflictDoNothing()
      .returning({ id: sheets.id });
    if (!inserted.length) return { sheetId, result: 'duplicate' as const };
    await box.job(tx, OMR_QUEUE, 'read', { sheetId }, { jobId: `omr-${sheetId}-${sha.slice(0, 12)}` });
    return { sheetId, result: 'stored' as const };
  });
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

// Score a sheet against every key version of its shift. Each (sheet, key)
// pair is stored once; doing this again changes nothing.
export async function scoreAgainstKeys(tx: Tx, sheetId: string, shift: number, answers: (string | null)[]) {
  const keys = await tx.select().from(answerKeys).where(eq(answerKeys.shift, shift));
  if (!keys.length) return;
  await tx
    .insert(scores)
    .values(keys.map((k) => ({ sheetId, keyId: k.id, ...scoreSheet(answers, k.items) })))
    .onConflictDoNothing();
}

type Candidate = typeof candidates.$inferSelect;

async function markForReview(tx: Tx, sheetId: string, reason: string, fields: Partial<typeof sheets.$inferInsert> = {}) {
  await tx.update(sheets).set({ ...fields, status: 'needs_review', issue: reason, claimedBy: null, claimedUntil: null }).where(eq(sheets.id, sheetId));
}

// The last step for every readable sheet, machine-read or reviewed.
export async function finalizeRead(
  tx: Tx,
  sheetId: string,
  cand: Candidate,
  answers: (string | null)[],
  source: 'machine' | 'manual',
  reviewer: string | null,
) {
  const shift = cand.shift!;
  const [other] = await tx
    .select({ id: sheets.id })
    .from(sheets)
    .where(and(eq(sheets.applicantId, cand.applicantId), eq(sheets.shift, shift), eq(sheets.status, 'read'), ne(sheets.id, sheetId)));
  if (other) {
    await markForReview(tx, sheetId, `candidate already has a scored sheet (${other.id})`, { regNo: cand.regNo, applicantId: cand.applicantId, shift, answers });
    return 'needs_review';
  }
  const [att] = await tx.select().from(attendance).where(and(eq(attendance.applicantId, cand.applicantId), eq(attendance.shift, shift)));
  const absent = att?.status === 'absent';
  await tx
    .update(sheets)
    .set({
      status: absent ? 'flagged_absent' : 'read',
      issue: absent ? 'candidate marked absent at the centre' : null,
      regNo: cand.regNo,
      applicantId: cand.applicantId,
      shift,
      answers,
      source,
      reviewedBy: reviewer,
      readAt: new Date(),
      claimedBy: null,
      claimedUntil: null,
    })
    .where(eq(sheets.id, sheetId));
  if (absent) {
    await raiseAlert({ source: 'evaluation.scan', severity: 'warning', message: `Sheet ${sheetId} belongs to ${cand.regNo}, who was marked absent; flagged, not scored`, ref: sheetId });
    return 'flagged_absent';
  }
  await scoreAgainstKeys(tx, sheetId, shift, answers);
  return 'read';
}

export async function readUploadedSheet(sheetId: string) {
  const [s] = await db.select().from(sheets).where(eq(sheets.id, sheetId));
  if (!s || s.status !== 'received') return 'already_done';
  const image = await getObject(s.imageKey); // network errors: thrown, job retried

  let result;
  try {
    result = readSheet(image);
  } catch (err) {
    if (!(err instanceof CorruptSheetError)) throw err;
    // A broken image is a final outcome for this upload, not a reason to
    // retry: mark it, tell someone, move on. The hub can re-scan it.
    await db.update(sheets).set({ status: 'corrupt', issue: err.message }).where(and(eq(sheets.id, sheetId), eq(sheets.status, 'received')));
    await raiseAlert({ source: 'evaluation.omr', severity: 'critical', message: `Sheet ${sheetId} from ${s.hubId} is corrupt (${err.message}); ask the hub to re-scan`, ref: sheetId });
    return 'corrupt';
  }

  return db.transaction(async (tx) => {
    const [cur] = await tx.select().from(sheets).where(eq(sheets.id, sheetId)).for('update');
    if (cur.status !== 'received') return 'already_done';
    const [cand] = result.regNo ? await tx.select().from(candidates).where(eq(candidates.regNo, result.regNo)) : [];

    if (result.status === 'needs_review') {
      await markForReview(tx, sheetId, result.reason, { regNo: result.regNo, shift: result.shift, answers: result.answers, applicantId: cand?.applicantId ?? null });
      return 'needs_review';
    }
    if (!cand) {
      await markForReview(tx, sheetId, `registration number ${result.regNo} not found`, { regNo: result.regNo, shift: result.shift, answers: result.answers });
      return 'needs_review';
    }
    if (cand.shift == null) {
      // We have not heard about this candidate's seat yet; try again shortly.
      throw new Error(`allocation for ${cand.regNo} not known yet`);
    }
    if (result.shift !== cand.shift) {
      await markForReview(tx, sheetId, `sheet says shift ${result.shift} but candidate sat shift ${cand.shift}`, {
        regNo: cand.regNo,
        applicantId: cand.applicantId,
        shift: result.shift,
        answers: result.answers,
      });
      return 'needs_review';
    }
    return finalizeRead(tx, sheetId, cand, result.answers, 'machine', null);
  });
}

// ---------------------------------------------------------------------------
// Manual review
// ---------------------------------------------------------------------------

export async function claimNextForReview(reviewer: string) {
  const res = await db.execute<Record<string, unknown>>(sql`
    update evaluation.sheets set claimed_by = ${reviewer}, claimed_until = now() + interval '10 minutes'
    where id = (
      select id from evaluation.sheets
      where status = 'needs_review' and (claimed_until is null or claimed_until < now())
      order by received_at limit 1 for update skip locked)
    returning id, issue, reg_no as "regNo", shift, answers, hub_id as "hubId"`);
  return res.rows[0] ?? null;
}

export async function submitReview(sheetId: string, reviewer: string, regNo: string, answers: (string | null)[]) {
  return db.transaction(async (tx) => {
    const [s] = await tx.select().from(sheets).where(eq(sheets.id, sheetId)).for('update');
    if (!s) throw notFound();
    if (s.status !== 'needs_review') throw conflict(`Sheet is ${s.status}, not waiting for review`);
    const [cand] = await tx.select().from(candidates).where(eq(candidates.regNo, regNo));
    if (!cand) throw badRequest(`No candidate ${regNo}`);
    if (cand.shift == null) throw conflict('Candidate has no seat on record');
    const outcome = await finalizeRead(tx, sheetId, cand, answers, 'manual', reviewer);
    logger.info({ sheetId, reviewer, outcome }, 'sheet reviewed');
    return { sheetId, status: outcome };
  });
}

// ---------------------------------------------------------------------------
// Attendance (arrives late and out of order; last write by recorded time wins)
// ---------------------------------------------------------------------------

export async function applyAttendance(tx: Tx, d: { applicantId: string; shift: number; status: 'present' | 'absent'; recordedAt: string }) {
  const recordedAt = new Date(d.recordedAt);
  const changed = await tx
    .insert(attendance)
    .values({ applicantId: d.applicantId, shift: d.shift, status: d.status, recordedAt })
    .onConflictDoUpdate({
      target: [attendance.applicantId, attendance.shift],
      set: { status: d.status, recordedAt },
      setWhere: sql`${attendance.recordedAt} < ${recordedAt}`,
    })
    .returning();
  if (!changed.length) return 'older_ignored';

  if (d.status === 'absent') {
    const flagged = await tx
      .update(sheets)
      .set({ status: 'flagged_absent', issue: 'candidate marked absent at the centre' })
      .where(and(eq(sheets.applicantId, d.applicantId), eq(sheets.shift, d.shift), eq(sheets.status, 'read')))
      .returning({ id: sheets.id });
    for (const f of flagged) {
      await raiseAlert({ source: 'evaluation.attendance', severity: 'warning', message: `Sheet ${f.id} flagged: candidate later marked absent`, ref: f.id });
    }
    return 'absent';
  }
  // Marked present after all (a correction): a flagged sheet counts again.
  const back = await tx
    .update(sheets)
    .set({ status: 'read', issue: null })
    .where(and(eq(sheets.applicantId, d.applicantId), eq(sheets.shift, d.shift), eq(sheets.status, 'flagged_absent')))
    .returning();
  for (const s of back) await scoreAgainstKeys(tx, s.id, s.shift!, s.answers ?? []);
  return 'present';
}
