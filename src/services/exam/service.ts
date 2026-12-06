import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../../common/auth';
import { raiseAlert } from '../../common/alerts';
import { createDb, type Tx } from '../../common/db';
import { badRequest, conflict, notFound } from '../../common/errors';
import type { ApplicantV1, ApplicantV2, IssuedCard } from '../../common/events';
import { logger } from '../../common/logger';
import { makeOutbox } from '../../common/outbox';
import { enqueue, PRIORITY, startWorker } from '../../common/queues';
import { getObject, putObject } from '../../common/s3';
import type { InvariantResult, ServiceDefinition } from '../../common/service';
import { renderAdmitCard } from './admitCard';
import {
  allocate,
  allocationChecksum,
  reallocate,
  type AllocCandidate,
  type DisplacedCandidate,
  type Seat,
} from './allocation';
import * as schema from './schema';
import {
  admitCards,
  allocationHistory,
  allocationRuns,
  allocations,
  attendance,
  candidates,
  cardRuns,
  centres,
  inbox,
  outbox,
  unplaced,
} from './schema';

const { db } = createDb('exam', schema, 15);
const box = makeOutbox(outbox);

export const ALLOCATION_QUEUE = 'exam-allocation';
export const CARD_QUEUE = 'exam-admit-cards';
const CARD_CHUNK = 200;

// ---------------------------------------------------------------------------
// Allocation
// ---------------------------------------------------------------------------

async function loadAllocationInput() {
  const cand = await db.execute<{ id: string; ts: string; prefs: number[]; gf: boolean }>(sql`
    select applicant_id as id, (extract(epoch from submitted_at) * 1000)::bigint as ts,
           district_prefs as prefs, needs_ground_floor as gf
    from exam.candidates where fee_waived or fee_paid`);
  const seatRows = await db.execute<{ centre_id: number; code: string; district: number; shift: number; seat_no: number; ground_floor: boolean }>(sql`
    select s.centre_id, c.code, c.district, s.shift, s.seat_no, s.ground_floor
    from exam.seats s join exam.centres c on c.id = s.centre_id
    where c.status = 'active'`);
  const cs: AllocCandidate[] = cand.rows.map((r) => ({ id: r.id, submittedAt: Number(r.ts), prefs: r.prefs, groundFloor: r.gf }));
  const seatList: Seat[] = seatRows.rows.map((r) => ({
    centreId: r.centre_id,
    centreCode: r.code,
    district: r.district,
    shift: r.shift,
    seatNo: r.seat_no,
    groundFloor: r.ground_floor,
  }));
  return { cs, seatList };
}

async function runAllocation(runId: string) {
  const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.id, runId));
  if (!run || !['queued', 'running'].includes(run.status)) return run?.status ?? 'missing';
  await db.update(allocationRuns).set({ status: 'running' }).where(eq(allocationRuns.id, runId));

  const started = Date.now();
  const { cs, seatList } = await loadAllocationInput();
  const result = allocate(cs, seatList);
  const rows = result.assignments.map((a) => ({
    applicantId: a.applicantId,
    centreCode: a.seat.centreCode,
    shift: a.seat.shift,
    seatNo: a.seat.seatNo,
  }));
  const checksum = allocationChecksum(rows);
  logger.info({ runId, candidates: cs.length, seats: seatList.length, ms: Date.now() - started, checksum }, 'allocation computed');

  // Same data, same answer: if the last applied run produced exactly this,
  // there is nothing to change.
  const [last] = await db
    .select()
    .from(allocationRuns)
    .where(eq(allocationRuns.status, 'completed'))
    .orderBy(sql`finished_at desc`)
    .limit(1);
  if (last?.checksum === checksum) {
    await db
      .update(allocationRuns)
      .set({ status: 'identical', checksum, candidateCount: cs.length, allocated: rows.length, unallocated: result.unallocated.length, finishedAt: new Date(), note: `Identical to run ${last.id}` })
      .where(eq(allocationRuns.id, runId));
    return 'identical';
  }

  const [{ live }] = (await db.execute<{ live: number }>(sql`select count(*)::int as live from exam.admit_cards where status in ('queued','ready')`)).rows;
  if (live > 0 && !run.force) {
    await db
      .update(allocationRuns)
      .set({ status: 'rejected', checksum, finishedAt: new Date(), note: `Admit cards already issued (${live}). Re-run with force to move candidates; changed cards will be revoked.` })
      .where(eq(allocationRuns.id, runId));
    return 'rejected';
  }

  const centreById = new Map<number, { code: string; name: string; district: number }>();
  for (const c of await db.select().from(centres)) centreById.set(c.id, c);
  const regNos = new Map<string, string>();
  for (const r of (await db.execute<{ id: string; reg_no: string }>(sql`select applicant_id as id, reg_no from exam.candidates`)).rows) {
    regNos.set(r.id, r.reg_no);
  }

  await db.transaction(async (tx) => {
    const previous = new Map<string, { centreId: number; shift: number; seatNo: number; version: number }>();
    for (const p of await tx.select().from(allocations)) previous.set(p.applicantId, p);

    const records = result.assignments.map((a) => {
      const prev = previous.get(a.applicantId);
      const same = prev && prev.centreId === a.seat.centreId && prev.shift === a.seat.shift && prev.seatNo === a.seat.seatNo;
      return {
        applicantId: a.applicantId,
        centreId: a.seat.centreId,
        shift: a.seat.shift,
        seatNo: a.seat.seatNo,
        version: same ? prev!.version : (prev?.version ?? 0) + 1,
        runId,
        outsidePreference: a.outsidePreference,
        reason: 'allocation run',
      };
    });

    // Forced re-run after cards went out: revoke cards whose seat changed.
    if (live > 0) {
      const moved = records.filter((r) => r.version !== previous.get(r.applicantId)?.version).map((r) => r.applicantId);
      for (const id of [...moved, ...result.unallocated]) await revokeLiveCard(tx, id, 'allocation re-run moved this candidate');
    }

    await tx.delete(allocations);
    await tx.delete(unplaced);
    for (let i = 0; i < records.length; i += 5000) {
      await tx.insert(allocations).values(records.slice(i, i + 5000));
    }
    const changed = records.filter((r) => r.version !== previous.get(r.applicantId)?.version);
    for (let i = 0; i < changed.length; i += 5000) {
      await tx.insert(allocationHistory).values(
        changed.slice(i, i + 5000).map((r) => ({ applicantId: r.applicantId, version: r.version, centreId: r.centreId, shift: r.shift, seatNo: r.seatNo, reason: 'allocation run' })),
      );
    }
    if (result.unallocated.length) {
      await tx.insert(unplaced).values(result.unallocated.map((id) => ({ applicantId: id, reason: 'no seat left in any district' })));
    }

    // Snapshot for other services (claim check): one JSON line per seat.
    const lines = records.map((r) => {
      const c = centreById.get(r.centreId)!;
      return JSON.stringify({
        applicantId: r.applicantId,
        regNo: regNos.get(r.applicantId),
        centreCode: c.code,
        centreName: c.name,
        district: c.district,
        shift: r.shift,
        seatNo: r.seatNo,
        version: r.version,
      });
    });
    const snapshotKey = `snapshots/allocation/${runId}.jsonl.gz`;
    await putObject(snapshotKey, gzipSync(lines.join('\n')), 'application/gzip');

    await tx
      .update(allocationRuns)
      .set({ status: 'completed', checksum, candidateCount: cs.length, allocated: records.length, unallocated: result.unallocated.length, snapshotKey, finishedAt: new Date() })
      .where(eq(allocationRuns.id, runId));
    await box.event(tx, 'exam.allocation_published', {
      runId,
      checksum,
      count: records.length,
      unallocated: result.unallocated.length,
      snapshotKey,
    });
  });

  if (result.unallocated.length) {
    await raiseAlert({
      source: 'exam.allocation',
      severity: 'critical',
      message: `${result.unallocated.length} eligible candidates could not be seated (not enough seats)`,
      ref: runId,
    });
  }
  logger.info({ runId, allocated: rows.length, ms: Date.now() - started }, 'allocation applied');
  return 'completed';
}

// ---------------------------------------------------------------------------
// Admit cards
// ---------------------------------------------------------------------------

async function revokeLiveCard(tx: Tx, applicantId: string, reason: string) {
  const live = await tx
    .update(admitCards)
    .set({ status: 'revoked', revokedAt: new Date(), revokeReason: reason })
    .where(and(eq(admitCards.applicantId, applicantId), inArray(admitCards.status, ['queued', 'ready'])))
    .returning();
  for (const card of live) {
    await box.event(tx, 'exam.admit_card_revoked', { cardId: card.id, applicantId, reason });
  }
  return live[0];
}

// Replace a candidate's card (seat moved or photo changed). The new card
// goes on the urgent lane so it does not wait behind a bulk run.
async function reissueCard(tx: Tx, applicantId: string, reason: string) {
  const old = await revokeLiveCard(tx, applicantId, reason);
  if (!old) return null; // cards not released to this candidate yet; bulk run will cover them
  const [alloc] = await tx.select().from(allocations).where(eq(allocations.applicantId, applicantId));
  const [cand] = await tx.select().from(candidates).where(eq(candidates.applicantId, applicantId));
  if (!alloc || !cand) return null;
  const id = randomUUID();
  await tx
    .insert(admitCards)
    .values({ id, applicantId, allocationVersion: alloc.version, photoVersion: cand.photoVersion, status: 'queued', reissue: true })
    .onConflictDoNothing();
  await box.job(tx, CARD_QUEUE, 'urgent', { cardIds: [id] }, { jobId: `card-${id}`, priority: PRIORITY.urgent });
  return id;
}

async function releaseAdmitCards() {
  return db.transaction(async (tx) => {
    const runId = randomUUID();
    await tx.execute(sql`
      insert into exam.admit_cards (id, applicant_id, allocation_version, photo_version, status, run_id)
      select gen_random_uuid(), a.applicant_id, a.version, c.photo_version, 'queued', ${runId}
      from exam.allocations a join exam.candidates c on c.applicant_id = a.applicant_id
      where not exists (
        select 1 from exam.admit_cards k where k.applicant_id = a.applicant_id and k.status in ('queued', 'ready'))
      on conflict do nothing`);
    const ids = (await tx.execute<{ id: string }>(sql`select id from exam.admit_cards where run_id = ${runId} order by id`)).rows.map((r) => r.id);
    await tx.insert(cardRuns).values({ id: runId, total: ids.length });
    const chunks = [];
    for (let i = 0; i < ids.length; i += CARD_CHUNK) {
      chunks.push({
        jobName: 'bulk',
        input: { cardIds: ids.slice(i, i + CARD_CHUNK) },
        opts: { jobId: `run-${runId}-${i / CARD_CHUNK}`, priority: PRIORITY.bulk },
      });
    }
    await box.jobs(tx, CARD_QUEUE, chunks);
    await box.event(tx, 'exam.admit_card_run_started', { runId, total: ids.length });
    return { runId, total: ids.length, jobs: chunks.length };
  });
}

type CardRow = {
  id: string;
  applicant_id: string;
  allocation_version: number;
  card_photo_version: number;
  reissue: boolean;
  run_id: string | null;
  reg_no: string;
  name: string;
  dob: string;
  photo_key: string | null;
  photo_version: number;
  needs_scribe: boolean;
  needs_ground_floor: boolean;
  shift: number;
  seat_no: number;
  version: number;
  code: string;
  centre_name: string;
  address: string;
  district: number;
};

// Render and store cards, committing every few so a killed worker loses at
// most one small batch (which is simply redone: same object key, and the
// status update only succeeds once).
async function generateCards(cardIds: string[]) {
  const rows = (
    await db.execute<CardRow>(sql`
      select k.id, k.applicant_id, k.allocation_version, k.photo_version as card_photo_version, k.reissue, k.run_id,
             c.reg_no, c.name, c.dob::text as dob, c.photo_key, c.photo_version, c.needs_scribe, c.needs_ground_floor,
             a.shift, a.seat_no, a.version, ce.code, ce.name as centre_name, ce.address, ce.district
      from exam.admit_cards k
      join exam.candidates c on c.applicant_id = k.applicant_id
      join exam.allocations a on a.applicant_id = k.applicant_id
      join exam.centres ce on ce.id = a.centre_id
      where k.id = any(${cardIds}::uuid[]) and k.status = 'queued'
      order by k.id`)
  ).rows;

  let issued = 0;
  for (let i = 0; i < rows.length; i += 25) {
    const batch = rows.slice(i, i + 25);
    const made: IssuedCard[] = [];
    for (const r of batch) {
      // A card for an old seat or old photo is about to be replaced; skip it.
      if (r.allocation_version !== r.version || r.card_photo_version !== r.photo_version) continue;
      const photo = r.photo_key ? await getObject(r.photo_key).catch(() => null) : null;
      const pdf = await renderAdmitCard(
        {
          cardId: r.id,
          regNo: r.reg_no,
          name: r.name,
          dob: r.dob,
          centreCode: r.code,
          centreName: r.centre_name,
          centreAddress: r.address,
          district: r.district,
          shift: r.shift,
          seatNo: r.seat_no,
          needsScribe: r.needs_scribe,
          groundFloor: r.needs_ground_floor,
        },
        photo,
      );
      const fileKey = `admit-cards/${r.id}.pdf`;
      await putObject(fileKey, pdf, 'application/pdf');
      made.push({
        cardId: r.id,
        applicantId: r.applicant_id,
        regNo: r.reg_no,
        fileKey,
        centreCode: r.code,
        centreName: r.centre_name,
        district: r.district,
        shift: r.shift,
        seatNo: r.seat_no,
        allocationVersion: r.version,
        reissue: r.reissue,
      });
    }
    if (!made.length) continue;
    await db.transaction(async (tx) => {
      const done = await tx
        .update(admitCards)
        .set({ status: 'ready', issuedAt: new Date(), fileKey: sql`'admit-cards/' || id || '.pdf'` })
        .where(and(inArray(admitCards.id, made.map((m) => m.cardId)), eq(admitCards.status, 'queued')))
        .returning({ id: admitCards.id });
      const doneIds = new Set(done.map((d) => d.id));
      const cards = made.filter((m) => doneIds.has(m.cardId));
      if (cards.length) {
        await box.event(tx, 'exam.admit_cards_issued', { runId: batch[0].run_id, cards });
      }
      issued += cards.length;
    });
  }
  return { requested: cardIds.length, issued };
}

// Cards queued for a while with nothing working on them (their job went to
// the DLQ, or was lost) are put back on the queue. Generation is idempotent,
// so an extra job costs a little time and nothing else.
async function sweepStuckCards() {
  const stuck = (
    await db.execute<{ id: string }>(sql`
      select id from exam.admit_cards where status = 'queued' and created_at < now() - interval '10 minutes'
      order by created_at limit 2000`)
  ).rows.map((r) => r.id);
  const minute = Math.floor(Date.now() / 60000);
  for (let i = 0; i < stuck.length; i += CARD_CHUNK) {
    await enqueue(CARD_QUEUE, 'sweep', { cardIds: stuck.slice(i, i + CARD_CHUNK) }, { jobId: `sweep-${minute}-${i}`, priority: PRIORITY.normal });
  }
  if (stuck.length) logger.warn({ count: stuck.length }, 're-queued stuck admit cards');
}

// ---------------------------------------------------------------------------
// Centre cancellation
// ---------------------------------------------------------------------------

async function cancelCentre(code: string, reason: string) {
  const result = await db.transaction(async (tx) => {
    const [centre] = await tx.select().from(centres).where(eq(centres.code, code)).for('update');
    if (!centre) throw notFound(`No centre ${code}`);
    if (centre.status === 'cancelled') throw conflict(`Centre ${code} is already cancelled`);
    await tx.update(centres).set({ status: 'cancelled', cancelReason: reason, cancelledAt: new Date() }).where(eq(centres.id, centre.id));

    const displacedRows = (
      await tx.execute<{ applicant_id: string; ts: string; prefs: number[]; gf: boolean; shift: number }>(sql`
        select a.applicant_id, (extract(epoch from c.submitted_at) * 1000)::bigint as ts, c.district_prefs as prefs,
               c.needs_ground_floor as gf, a.shift
        from exam.allocations a join exam.candidates c on c.applicant_id = a.applicant_id
        where a.centre_id = ${centre.id}
        for update of a`)
    ).rows;
    const displaced: DisplacedCandidate[] = displacedRows.map((r) => ({
      id: r.applicant_id,
      submittedAt: Number(r.ts),
      prefs: r.prefs,
      groundFloor: r.gf,
      oldDistrict: centre.district,
      oldShift: r.shift,
    }));

    // Free seats: active centres, nobody sitting there.
    const free = (
      await tx.execute<{ centre_id: number; code: string; district: number; shift: number; seat_no: number; ground_floor: boolean }>(sql`
        select s.centre_id, ce.code, ce.district, s.shift, s.seat_no, s.ground_floor
        from exam.seats s
        join exam.centres ce on ce.id = s.centre_id and ce.status = 'active'
        left join exam.allocations a on a.centre_id = s.centre_id and a.shift = s.shift and a.seat_no = s.seat_no
        where a.applicant_id is null`)
    ).rows.map<Seat>((r) => ({ centreId: r.centre_id, centreCode: r.code, district: r.district, shift: r.shift, seatNo: r.seat_no, groundFloor: r.ground_floor }));

    const plan = reallocate(displaced, free);
    const centreInfo = new Map((await tx.select().from(centres)).map((c) => [c.id, c]));
    const reasonText = `centre ${code} cancelled: ${reason}`;

    let reissued = 0;
    for (const a of plan.assignments) {
      const [moved] = await tx
        .update(allocations)
        .set({
          centreId: a.seat.centreId,
          shift: a.seat.shift,
          seatNo: a.seat.seatNo,
          version: sql`${allocations.version} + 1`,
          outsidePreference: a.outsidePreference,
          reason: reasonText,
          updatedAt: new Date(),
        })
        .where(eq(allocations.applicantId, a.applicantId))
        .returning();
      await tx.insert(allocationHistory).values({ applicantId: a.applicantId, version: moved.version, centreId: moved.centreId, shift: moved.shift, seatNo: moved.seatNo, reason: reasonText });
      const [cand] = await tx.select({ regNo: candidates.regNo }).from(candidates).where(eq(candidates.applicantId, a.applicantId));
      const c = centreInfo.get(a.seat.centreId)!;
      await box.event(tx, 'exam.seat_reallocated', {
        applicantId: a.applicantId,
        regNo: cand.regNo,
        centreCode: c.code,
        centreName: c.name,
        district: c.district,
        shift: moved.shift,
        seatNo: moved.seatNo,
        version: moved.version,
        reason: reasonText,
      });
      if (await reissueCard(tx, a.applicantId, reasonText)) reissued++;
    }
    for (const id of plan.unallocated) {
      await tx.delete(allocations).where(eq(allocations.applicantId, id));
      await tx.insert(unplaced).values({ applicantId: id, reason: reasonText }).onConflictDoNothing();
      await revokeLiveCard(tx, id, reasonText);
    }
    return { centre: code, displaced: displaced.length, moved: plan.assignments.length, unplaced: plan.unallocated.length, cardsReissued: reissued };
  });
  if (result.unplaced) {
    await raiseAlert({ source: 'exam.cancellation', severity: 'critical', message: `${result.unplaced} candidates from ${code} could not be re-seated`, ref: code });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Invariants
// ---------------------------------------------------------------------------

async function invariants(): Promise<InvariantResult[]> {
  const rows = async (q: string) => (await db.execute<Record<string, unknown>>(sql.raw(q))).rows;
  const overfilled = await rows(`
    select a.centre_id, a.shift, count(*)::int as allocated,
           (select count(*)::int from exam.seats s where s.centre_id = a.centre_id and s.shift = a.shift) as seats
    from exam.allocations a group by a.centre_id, a.shift
    having count(*) > (select count(*) from exam.seats s where s.centre_id = a.centre_id and s.shift = a.shift) limit 20`);
  const atCancelled = await rows(`
    select a.applicant_id from exam.allocations a join exam.centres c on c.id = a.centre_id where c.status = 'cancelled' limit 20`);
  const accessibility = await rows(`
    select a.applicant_id from exam.allocations a
    join exam.candidates c on c.applicant_id = a.applicant_id
    join exam.seats s on s.centre_id = a.centre_id and s.shift = a.shift and s.seat_no = a.seat_no
    where c.needs_ground_floor and not s.ground_floor limit 20`);
  const [hasRun] = await rows(`select count(*)::int as n from exam.allocation_runs where status = 'completed'`);
  const unseated = (hasRun.n as number) > 0
    ? await rows(`
      select c.applicant_id from exam.candidates c
      left join exam.allocations a on a.applicant_id = c.applicant_id
      left join exam.unplaced u on u.applicant_id = c.applicant_id
      where (c.fee_waived or c.fee_paid) and a.applicant_id is null and u.applicant_id is null
        and c.submitted_at < (select max(created_at) from exam.allocation_runs where status = 'completed')
      limit 20`)
    : [];
  const staleCards = await rows(`
    select k.id from exam.admit_cards k
    join exam.allocations a on a.applicant_id = k.applicant_id
    join exam.candidates c on c.applicant_id = k.applicant_id
    where k.status = 'ready' and (k.allocation_version <> a.version or k.photo_version <> c.photo_version) limit 20`);
  const orphanCards = await rows(`
    select k.id from exam.admit_cards k left join exam.allocations a on a.applicant_id = k.applicant_id
    where k.status in ('queued','ready') and a.applicant_id is null limit 20`);
  return [
    { id: 'I2.capacity', description: 'No centre/shift has more candidates than seats', ok: overfilled.length === 0, detail: overfilled },
    { id: 'I2.cancelled_empty', description: 'Nobody is seated at a cancelled centre', ok: atCancelled.length === 0, detail: atCancelled },
    { id: 'I2.accessibility', description: 'Everyone who needs a ground-floor seat has one', ok: accessibility.length === 0, detail: accessibility },
    { id: 'I3.one_seat', description: 'Every eligible candidate holds exactly one seat (or is reported unplaced)', ok: unseated.length === 0, detail: unseated },
    { id: 'I8.cards_current', description: 'Every valid admit card matches the current seat and photo', ok: staleCards.length === 0, detail: staleCards },
    { id: 'I8.cards_have_seat', description: 'No valid admit card without a seat', ok: orphanCards.length === 0, detail: orphanCards },
  ];
}

// ---------------------------------------------------------------------------
// Event handlers
// ---------------------------------------------------------------------------

async function upsertCandidates(tx: Tx, list: ApplicantV1[]) {
  if (!list.length) return;
  await tx
    .insert(candidates)
    .values(
      list.map((a) => ({
        applicantId: a.applicantId,
        regNo: a.regNo,
        name: a.name,
        dob: a.dob,
        districtPrefs: a.districtPrefs,
        needsGroundFloor: a.needsGroundFloor,
        needsScribe: a.needsScribe,
        feeWaived: a.feeWaived,
        submittedAt: new Date(a.submittedAt),
        photoKey: a.photoKey,
        photoVersion: a.photoVersion,
      })),
    )
    .onConflictDoNothing();
}

const definition: ServiceDefinition = {
  name: 'exam',
  db,
  migrationsFolder: path.join(import.meta.dirname, 'migrations'),
  outbox,
  inbox,
  queues: [ALLOCATION_QUEUE, CARD_QUEUE],
  invariants,

  handlers: {
    'applicant.registered': {
      version: 2,
      handle: async (tx, d: ApplicantV2) =>
        upsertCandidates(tx, [
          {
            applicantId: d.applicantId,
            regNo: d.regNo,
            name: d.fullName,
            dob: d.dob,
            phone: d.contact.phone,
            districtPrefs: d.districtPrefs,
            needsGroundFloor: d.accessibility.groundFloor,
            needsScribe: d.accessibility.scribe,
            feeWaived: d.feeWaived,
            submittedAt: d.submittedAt,
            photoKey: d.photoKey,
            photoVersion: d.photoVersion,
          },
        ]),
    },
    'applicant.registered_batch': {
      version: 1,
      handle: async (tx, d: { applicants: ApplicantV1[] }) => upsertCandidates(tx, d.applicants),
    },
    'payment.fee_paid': {
      version: 1,
      handle: async (tx, d: { applicantId: string }) => {
        const updated = await tx.update(candidates).set({ feePaid: true }).where(eq(candidates.applicantId, d.applicantId)).returning();
        // Arrived before the registration event: fail so the queue retries later.
        if (!updated.length) throw new Error(`fee_paid for unknown applicant ${d.applicantId}, will retry`);
      },
    },
    'applicant.photo_updated': {
      version: 1,
      handle: async (tx, d: { applicantId: string; photoKey: string; photoVersion: number }) => {
        const [c] = await tx.select().from(candidates).where(eq(candidates.applicantId, d.applicantId)).for('update');
        if (!c) throw new Error(`photo_updated for unknown applicant ${d.applicantId}, will retry`);
        // Out-of-order safe: an older photo version never overwrites a newer one.
        if (d.photoVersion <= c.photoVersion) return;
        await tx.update(candidates).set({ photoKey: d.photoKey, photoVersion: d.photoVersion }).where(eq(candidates.applicantId, d.applicantId));
        await reissueCard(tx, d.applicantId, 'photo updated');
      },
    },
  },

  workers: {
    allocation: () => startWorker<{ runId: string }>(ALLOCATION_QUEUE, ({ runId }) => runAllocation(runId), { concurrency: 1, lockDurationMs: 300_000 }),
    'admit-cards': () => {
      startWorker<{ cardIds: string[] }>(CARD_QUEUE, ({ cardIds }) => generateCards(cardIds), { concurrency: 2, lockDurationMs: 120_000 });
      setInterval(() => sweepStuckCards().catch((err) => logger.error({ err }, 'card sweep failed')), 60_000).unref();
    },
  },

  routes: (r) => {
    const controller = requireRole('controller', 'admin');

    // Seed / maintain centres. Each centre gets the same seats in every shift;
    // the first `groundFloorSeats` seat numbers are on the ground floor.
    r.post('/admin/centres/bulk', controller, async (req, res) => {
      const input = z
        .object({
          centres: z.array(
            z.object({
              code: z.string().min(2),
              name: z.string(),
              district: z.number().int().min(1).max(30),
              address: z.string().default(''),
              seats: z.number().int().min(1).max(5000),
              groundFloorSeats: z.number().int().min(0),
            }),
          ),
        })
        .parse(req.body);
      let created = 0;
      await db.transaction(async (tx) => {
        for (const c of input.centres) {
          const [row] = await tx
            .insert(centres)
            .values({ code: c.code, name: c.name, district: c.district, address: c.address || `${c.name}, District ${c.district}` })
            .onConflictDoNothing()
            .returning();
          if (!row) continue;
          await tx.execute(sql`
            insert into exam.seats (centre_id, shift, seat_no, ground_floor)
            select ${row.id}, sh, n, n <= ${Math.min(c.groundFloorSeats, c.seats)}
            from generate_series(1, 3) sh, generate_series(1, ${c.seats}) n`);
          created++;
        }
      });
      res.json({ created });
    });

    r.get('/admin/centres', controller, async (_req, res) => {
      const rows = await db.execute(sql`
        select c.code, c.name, c.district, c.status, c.cancel_reason,
               (select count(*)::int from exam.seats s where s.centre_id = c.id) as seats,
               (select count(*)::int from exam.allocations a where a.centre_id = c.id) as allocated
        from exam.centres c order by c.code`);
      res.json(rows.rows);
    });

    r.post('/admin/allocation/run', controller, async (req, res) => {
      const { force } = z.object({ force: z.boolean().default(false) }).parse(req.body ?? {});
      const id = randomUUID();
      await db.transaction(async (tx) => {
        await tx.insert(allocationRuns).values({ id, status: 'queued', force });
        await box.job(tx, ALLOCATION_QUEUE, 'run', { runId: id }, { jobId: `alloc-${id}`, attempts: 3 });
      });
      res.status(202).json({ runId: id, status: 'queued' });
    });

    r.get('/admin/allocation/runs/:id', controller, async (req, res) => {
      const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.id, String(req.params.id)));
      if (!run) throw notFound();
      res.json(run);
    });

    r.get('/admin/allocation/runs', controller, async (_req, res) => {
      res.json(await db.select().from(allocationRuns).orderBy(sql`created_at desc`).limit(20));
    });

    r.post('/admin/admit-cards/release', controller, async (_req, res) => {
      const [{ n }] = (await db.execute<{ n: number }>(sql`select count(*)::int as n from exam.allocations`)).rows;
      if (n === 0) throw badRequest('Run allocation first');
      res.status(202).json(await releaseAdmitCards());
    });

    r.get('/admin/admit-cards/progress', controller, async (_req, res) => {
      const rows = await db.execute(sql`select status, reissue, count(*)::int as n from exam.admit_cards group by status, reissue`);
      const runs = await db.execute(sql`
        select r.id, r.total, r.created_at,
          (select count(*)::int from exam.admit_cards k where k.run_id = r.id and k.status = 'ready') as ready,
          (select count(*)::int from exam.admit_cards k where k.run_id = r.id and k.status = 'queued') as queued
        from exam.card_runs r order by r.created_at desc limit 10`);
      res.json({ byStatus: rows.rows, runs: runs.rows });
    });

    r.post('/admin/centres/:code/cancel', controller, async (req, res) => {
      const { reason } = z.object({ reason: z.string().min(3) }).parse(req.body);
      res.json(await cancelCentre(String(req.params.code), reason));
    });

    // Attendance uploads from centres, possibly hours late and out of order.
    r.post('/attendance', requireRole('controller', 'admin', 'hub'), async (req, res) => {
      const input = z
        .object({
          centreCode: z.string(),
          shift: z.number().int().min(1).max(3),
          records: z.array(z.object({ regNo: z.string(), status: z.enum(['present', 'absent']), recordedAt: z.string().datetime() })).max(5000),
        })
        .parse(req.body);
      const regNos = input.records.map((x) => x.regNo);
      const known = await db.select({ id: candidates.applicantId, regNo: candidates.regNo }).from(candidates).where(inArray(candidates.regNo, regNos));
      const idByReg = new Map(known.map((k) => [k.regNo, k.id]));
      const unknown = regNos.filter((x) => !idByReg.has(x));

      const applied = await db.transaction(async (tx) => {
        let count = 0;
        for (const rec of input.records) {
          const applicantId = idByReg.get(rec.regNo);
          if (!applicantId) continue;
          const changed = await tx
            .insert(attendance)
            .values({ applicantId, shift: input.shift, status: rec.status, centreCode: input.centreCode, recordedAt: new Date(rec.recordedAt) })
            .onConflictDoUpdate({
              target: [attendance.applicantId, attendance.shift],
              set: { status: rec.status, centreCode: input.centreCode, recordedAt: new Date(rec.recordedAt), receivedAt: new Date() },
              setWhere: sql`${attendance.recordedAt} < ${new Date(rec.recordedAt)}`,
            })
            .returning();
          if (changed.length) {
            count++;
            await box.event(tx, 'exam.attendance_recorded', {
              applicantId,
              regNo: rec.regNo,
              shift: input.shift,
              status: rec.status,
              recordedAt: new Date(rec.recordedAt).toISOString(),
              centreCode: input.centreCode,
            });
          }
        }
        return count;
      });
      res.json({ received: input.records.length, applied, ignoredAsOlder: input.records.length - applied - unknown.length, unknown });
    });

    // Seat list for a centre/shift (centre staff and scanning hubs need it).
    r.get('/admin/allocations', requireRole('controller', 'admin', 'hub'), async (req, res) => {
      const q = z
        .object({
          centreCode: z.string().optional(),
          shift: z.coerce.number().int().optional(),
          offset: z.coerce.number().int().min(0).default(0),
          limit: z.coerce.number().int().min(1).max(10000).default(1000),
        })
        .parse(req.query);
      const rows = await db.execute(sql`
        select c.reg_no as "regNo", c.applicant_id as "applicantId", ce.code as "centreCode", ce.district, a.shift, a.seat_no as "seatNo", a.version
        from exam.allocations a
        join exam.candidates c on c.applicant_id = a.applicant_id
        join exam.centres ce on ce.id = a.centre_id
        where (${q.centreCode ?? null}::text is null or ce.code = ${q.centreCode ?? null})
          and (${q.shift ?? null}::int is null or a.shift = ${q.shift ?? null})
        order by c.reg_no offset ${q.offset} limit ${q.limit}`);
      res.json(rows.rows);
    });

    r.get('/admin/summary', requireRole('controller', 'admin', 'helpdesk'), async (_req, res) => {
      const [s] = (
        await db.execute(sql`
          select
            (select count(*)::int from exam.candidates) as candidates,
            (select count(*)::int from exam.candidates where fee_waived or fee_paid) as eligible,
            (select count(*)::int from exam.allocations) as allocated,
            (select count(*)::int from exam.unplaced) as unplaced,
            (select count(*)::int from exam.centres where status = 'active') as active_centres,
            (select count(*)::int from exam.centres where status = 'cancelled') as cancelled_centres,
            (select count(*)::int from exam.seats s join exam.centres c on c.id = s.centre_id where c.status = 'active') as seats,
            (select count(*)::int from exam.admit_cards where status = 'ready') as cards_ready,
            (select count(*)::int from exam.admit_cards where status = 'queued') as cards_queued,
            (select count(*)::int from exam.admit_cards where status = 'revoked') as cards_revoked,
            (select count(*)::int from exam.attendance) as attendance_records`)
      ).rows;
      res.json(s);
    });

    // Helpdesk: where is this candidate's admit card, and why.
    r.get('/admin/candidates/:regNo', requireRole('helpdesk', 'controller', 'admin'), async (req, res) => {
      const [c] = await db.select().from(candidates).where(eq(candidates.regNo, String(req.params.regNo)));
      if (!c) throw notFound();
      const [alloc] = await db.select().from(allocations).where(eq(allocations.applicantId, c.applicantId));
      const history = await db.select().from(allocationHistory).where(eq(allocationHistory.applicantId, c.applicantId)).orderBy(allocationHistory.id);
      const cards = await db
        .select({ id: admitCards.id, status: admitCards.status, reissue: admitCards.reissue, allocationVersion: admitCards.allocationVersion, photoVersion: admitCards.photoVersion, createdAt: admitCards.createdAt, issuedAt: admitCards.issuedAt, revokedAt: admitCards.revokedAt, revokeReason: admitCards.revokeReason })
        .from(admitCards)
        .where(eq(admitCards.applicantId, c.applicantId))
        .orderBy(admitCards.createdAt);
      const [u] = await db.select().from(unplaced).where(eq(unplaced.applicantId, c.applicantId));
      res.json({ regNo: c.regNo, eligible: c.feeWaived || c.feePaid, photoVersion: c.photoVersion, allocation: alloc ?? null, unplaced: u ?? null, history, cards });
    });

  },
};

export default definition;
