import { gzipSync } from 'node:zlib';
import { asc, desc, eq, sql } from 'drizzle-orm';
import { clock } from '../../common/clock';
import { badRequest } from '../../common/errors';
import { logger } from '../../common/logger';
import { departmentRoster } from '../../common/reference';
import { putObject } from '../../common/s3';
import { box, db } from './context';
import { latestKey } from './keys';
import { answerKeys, marks, normalisationRuns, resultEntries, resultRevisions, scoreRuns } from './schema';
import {
  buildMerit,
  computeParams,
  explainKeyChange,
  meritChecksum,
  normalise,
  scoreSheet,
  type KeyItem,
  type MeritEntry,
  type MeritInput,
  type NormalisationParams,
} from './scoring';

const SHIFTS = [1, 2, 3];

// Test-only fault: shift one shift's mean, to stage "the normalisation was
// wrong" (scenario 14). Recorded with the normalisation version, so a
// rebuild reproduces exactly what was published.
export interface NormalisationFault {
  shift: number;
  meanOffset: number;
}

// ---------------------------------------------------------------------------
// Gate: a result may be prepared only when every sheet has been scored
// against the final key (invariant 6). Anything that could still change a
// mark blocks it.
// ---------------------------------------------------------------------------
export async function publicationGate() {
  const issues: string[] = [];
  const finalKeys: Record<number, typeof answerKeys.$inferSelect> = {};
  for (const s of SHIFTS) {
    const k = await latestKey(db, s, 'final');
    if (!k) issues.push(`shift ${s}: no final answer key`);
    else finalKeys[s] = k;
  }
  const one = async (q: ReturnType<typeof sql>) => Number((await db.execute<{ n: number }>(q)).rows[0].n);

  const pending = await one(sql`select count(*)::int as n from evaluation.sheets where status in ('received', 'needs_review')`);
  if (pending) issues.push(`${pending} sheets still being read or waiting for manual review`);
  const corrupt = await one(sql`select count(*)::int as n from evaluation.sheets where status = 'corrupt'`);
  if (corrupt) issues.push(`${corrupt} corrupt sheets need a re-scan`);
  const runsOpen = await one(sql`select count(*)::int as n from evaluation.score_runs where status <> 'completed'`);
  if (runsOpen) issues.push(`${runsOpen} scoring runs still in progress`);

  if (Object.keys(finalKeys).length === SHIFTS.length) {
    const unscored = await one(sql`
      select count(*)::int as n from evaluation.sheets s
      where s.status = 'read' and not exists (
        select 1 from evaluation.scores sc where sc.sheet_id = s.id and sc.key_id = (
          select id from evaluation.answer_keys k where k.shift = s.shift and k.stage = 'final' order by version desc limit 1))`);
    if (unscored) issues.push(`${unscored} sheets not yet scored against the final key`);
  }
  const noAttendance = await one(sql`
    select count(*)::int as n from evaluation.sheets s
    where s.status = 'read' and not exists (
      select 1 from evaluation.attendance a where a.applicant_id = s.applicant_id and a.shift = s.shift)`);
  if (noAttendance) issues.push(`${noAttendance} sheets without an attendance record from the centre`);
  // Present at the centre but no sheet: a sheet may have been lost.
  const missing = await one(sql`
    select count(*)::int as n from evaluation.attendance a
    where a.status = 'present' and not exists (
      select 1 from evaluation.sheets s where s.applicant_id = a.applicant_id and s.shift = a.shift and s.status in ('read', 'flagged_absent'))`);
  if (missing) issues.push(`${missing} candidates marked present have no scored sheet`);

  const scored = await one(sql`select count(*)::int as n from evaluation.sheets where status = 'read'`);
  if (!scored) issues.push('no scored sheets');
  return { ok: issues.length === 0, issues, finalKeys };
}

// ---------------------------------------------------------------------------
// Computing a merit list (shared by prepare and rebuild)
// ---------------------------------------------------------------------------

interface ScoredRow {
  applicantId: string;
  regNo: string;
  dob: string;
  shift: number;
  sheetId: string;
  keyId: number;
  quarters: number;
  wrong: number;
  answers: (string | null)[];
}

function applyFault(params: NormalisationParams, fault: NormalisationFault | null): NormalisationParams {
  if (!fault) return params;
  const copy = structuredClone(params);
  const s = copy.shifts[String(fault.shift)];
  if (s) s.mean += fault.meanOffset;
  return copy;
}

function computeMerit(rows: ScoredRow[], fault: NormalisationFault | null) {
  const byShift = new Map<number, number[]>();
  for (const r of rows) {
    const list = byShift.get(r.shift) ?? [];
    list.push(r.quarters);
    byShift.set(r.shift, list);
  }
  const params = applyFault(computeParams(byShift), fault);
  const inputs: MeritInput[] = rows.map((r) => ({
    applicantId: r.applicantId,
    regNo: r.regNo,
    shift: r.shift,
    sheetId: r.sheetId,
    keyId: r.keyId,
    quarters: r.quarters,
    wrong: r.wrong,
    dob: r.dob,
    normalised: normalise(r.quarters, params.shifts[String(r.shift)], params.overall),
  }));
  const merit = buildMerit(inputs, departmentRoster());
  return { params, merit, checksum: meritChecksum(merit) };
}

type PrevEntry = typeof resultEntries.$inferSelect;

function selectionsByDept(entries: { applicantId: string; selected: boolean; departmentCode: string | null }[]) {
  const m = new Map<string, Set<string>>();
  for (const e of entries) {
    if (!e.selected || !e.departmentCode) continue;
    if (!m.has(e.departmentCode)) m.set(e.departmentCode, new Set());
    m.get(e.departmentCode)!.add(e.applicantId);
  }
  return m;
}

function departmentsAffected(merit: MeritEntry[], prev: PrevEntry[] | null) {
  const now = selectionsByDept(merit);
  if (!prev) return [...now.keys()].sort();
  const before = selectionsByDept(prev);
  const all = new Set([...now.keys(), ...before.keys()]);
  return [...all]
    .filter((d) => {
      const a = now.get(d) ?? new Set();
      const b = before.get(d) ?? new Set();
      return a.size !== b.size || [...a].some((x) => !b.has(x));
    })
    .sort();
}

const isChanged = (e: MeritEntry, p: PrevEntry | undefined) =>
  !!p && (p.quarters !== e.quarters || p.normalised !== e.normalised || p.rank !== e.rank || p.selected !== e.selected || p.departmentCode !== e.departmentCode);

// ---------------------------------------------------------------------------
// Prepare a revision: compute, store, write the snapshot, announce it.
// ---------------------------------------------------------------------------

export interface PrepareRequest {
  requestId: string;
  publishAt: string;
  reason: string;
  fault?: NormalisationFault | null;
}

async function loadScoredRows(finalKeyIds: Record<number, number>): Promise<ScoredRow[]> {
  const res = await db.execute<{
    applicant_id: string;
    reg_no: string;
    dob: string;
    shift: number;
    sheet_id: string;
    key_id: number;
    quarters: number;
    wrong: number;
    answers: (string | null)[];
  }>(sql`
    select s.applicant_id, c.reg_no, c.dob::text as dob, s.shift, s.id as sheet_id, sc.key_id, sc.quarters, sc.wrong, s.answers
    from evaluation.sheets s
    join evaluation.candidates c on c.applicant_id = s.applicant_id
    join evaluation.scores sc on sc.sheet_id = s.id
      and sc.key_id = case s.shift when 1 then ${finalKeyIds[1]}::int when 2 then ${finalKeyIds[2]}::int else ${finalKeyIds[3]}::int end
    where s.status = 'read'`);
  return res.rows.map((r) => ({
    applicantId: r.applicant_id,
    regNo: r.reg_no,
    dob: r.dob,
    shift: r.shift,
    sheetId: r.sheet_id,
    keyId: r.key_id,
    quarters: r.quarters,
    wrong: r.wrong,
    answers: r.answers,
  }));
}

export async function prepareRevision(req: PrepareRequest) {
  const [already] = await db.select().from(resultRevisions).where(eq(resultRevisions.requestId, req.requestId));
  if (already) return { revisionNo: already.revisionNo, checksum: already.checksum, entryCount: already.entryCount, repeated: true };

  const publishAt = new Date(req.publishAt);
  if (publishAt.getUTCSeconds() !== 0 || publishAt.getUTCMilliseconds() !== 0) throw badRequest('publishAt must be on a whole minute');
  if (publishAt.getTime() < clock.nowMs() + 60_000) throw badRequest('publishAt must be at least a minute from now');

  const gate = await publicationGate();
  if (!gate.ok) return { blocked: gate.issues };

  const finalKeyIds = Object.fromEntries(Object.entries(gate.finalKeys).map(([s, k]) => [s, k.id])) as Record<number, number>;
  const rows = await loadScoredRows(finalKeyIds);
  const fault = req.fault ?? null;
  const { params, merit, checksum } = computeMerit(rows, fault);

  // What changed since the provisional key, per shift (only those questions
  // need checking for each candidate).
  const explainers = new Map<number, { prov: KeyItem[]; fin: KeyItem[] }>();
  for (const s of SHIFTS) {
    const prov = await latestKey(db, s, 'provisional');
    const fin = gate.finalKeys[s];
    if (!prov) continue;
    const changedQs = new Set(fin.items.filter((f) => JSON.stringify(f) !== JSON.stringify(prov.items.find((p) => p.q === f.q))).map((f) => f.q));
    explainers.set(s, { prov: prov.items.filter((i) => changedQs.has(i.q)), fin: fin.items.filter((i) => changedQs.has(i.q)) });
  }
  const answersById = new Map(rows.map((r) => [r.applicantId, r.answers]));

  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(9200)`);
    const [last] = await tx.select().from(resultRevisions).orderBy(desc(resultRevisions.revisionNo)).limit(1);
    const revisionNo = (last?.revisionNo ?? 0) + 1;
    const prev = last ? await tx.select().from(resultEntries).where(eq(resultEntries.revisionNo, last.revisionNo)) : null;
    const prevById = new Map((prev ?? []).map((p) => [p.applicantId, p]));
    const affected = departmentsAffected(merit, prev);

    const [norm] = await tx
      .insert(normalisationRuns)
      .values({ keyIds: Object.fromEntries(Object.entries(finalKeyIds).map(([k, v]) => [k, v])), params, faults: fault, reason: req.reason })
      .returning();
    for (let i = 0; i < merit.length; i += 5000) {
      await tx.insert(marks).values(
        merit.slice(i, i + 5000).map((m) => ({
          normalisationVersion: norm.version,
          applicantId: m.applicantId,
          sheetId: m.sheetId,
          keyId: m.keyId,
          quarters: m.quarters,
          wrong: m.wrong,
          normalised: m.normalised,
        })),
      );
      await tx.insert(resultEntries).values(
        merit.slice(i, i + 5000).map((m) => ({
          revisionNo,
          applicantId: m.applicantId,
          regNo: m.regNo,
          shift: m.shift,
          quarters: m.quarters,
          normalised: m.normalised,
          wrong: m.wrong,
          rank: m.rank,
          selected: m.selected,
          departmentCode: m.departmentCode,
          changed: isChanged(m, prevById.get(m.applicantId)),
        })),
      );
    }

    const keyVersions = Object.fromEntries(SHIFTS.map((s) => [s, gate.finalKeys[s].version]));
    const lines = [
      JSON.stringify({
        kind: 'header',
        revisionNo,
        publishAt: publishAt.toISOString(),
        reason: req.reason,
        isCorrection: revisionNo > 1,
        normalisationVersion: norm.version,
        params,
        keyVersions,
        checksum,
      }),
    ];
    for (const m of merit) {
      const p = prevById.get(m.applicantId);
      const ex = explainers.get(m.shift);
      lines.push(
        JSON.stringify({
          applicantId: m.applicantId,
          regNo: m.regNo,
          shift: m.shift,
          raw: m.quarters / 4,
          normalised: m.normalised,
          wrong: m.wrong,
          rank: m.rank,
          selected: m.selected,
          departmentCode: m.departmentCode,
          changed: isChanged(m, p),
          previous: p ? { raw: p.quarters / 4, normalised: p.normalised, rank: p.rank, selected: p.selected, departmentCode: p.departmentCode } : null,
          keyChanges: ex ? explainKeyChange(answersById.get(m.applicantId) ?? [], ex.prov, ex.fin) : [],
          trace: { sheetId: m.sheetId, keyId: m.keyId, keyVersion: keyVersions[m.shift], normalisationVersion: norm.version },
        }),
      );
    }
    const snapshotKey = `snapshots/results/revision-${revisionNo}-${req.requestId}.jsonl.gz`;
    await putObject(snapshotKey, gzipSync(lines.join('\n')), 'application/gzip');

    await tx.insert(resultRevisions).values({
      revisionNo,
      requestId: req.requestId,
      normalisationVersion: norm.version,
      publishAt,
      reason: req.reason,
      isCorrection: revisionNo > 1,
      snapshotKey,
      checksum,
      entryCount: merit.length,
      departmentsAffected: affected,
    });
    await box.event(tx, 'evaluation.result_revision_scheduled', {
      revisionNo,
      publishAt: publishAt.toISOString(),
      reason: req.reason,
      snapshotKey,
      checksum,
      entryCount: merit.length,
      normalisationVersion: norm.version,
      isCorrection: revisionNo > 1,
      departmentsAffected: affected,
    });
    return { revisionNo, checksum, entryCount: merit.length, departmentsAffected: affected };
  });
  logger.info({ ...result, publishAt }, 'result revision prepared');
  return result;
}

// Saga step: a scoring run finished. If it carried an auto-prepare request
// and every shift's final key is now fully scored, prepare the revision.
export async function onRunCompleted(runId: string) {
  const [run] = await db.select().from(scoreRuns).where(eq(scoreRuns.id, runId));
  if (!run?.autoPrepare) return 'no_follow_up';
  const gate = await publicationGate();
  if (!gate.ok) {
    logger.info({ runId, issues: gate.issues }, 'run completed; results not ready yet');
    return { waiting: gate.issues };
  }
  return prepareRevision({ requestId: `auto-${runId}`, publishAt: run.autoPrepare.publishAt, reason: run.autoPrepare.reason });
}

// ---------------------------------------------------------------------------
// Rebuild a merit list from history (scenario 18). Uses only what is
// recorded: the sheets' answers, the key versions and the normalisation run
// of that revision. Re-scores, re-normalises, re-ranks and checks the result
// against the checksum that was published.
// ---------------------------------------------------------------------------
export async function rebuildMerit(revisionNo: number) {
  const [rev] = await db.select().from(resultRevisions).where(eq(resultRevisions.revisionNo, revisionNo));
  if (!rev) throw badRequest(`No revision ${revisionNo}`);
  const [norm] = await db.select().from(normalisationRuns).where(eq(normalisationRuns.version, rev.normalisationVersion));
  const keyRows = await db.select().from(answerKeys);
  const keys = new Map(keyRows.map((k) => [k.id, k.items]));

  const res = await db.execute<{ applicant_id: string; reg_no: string; dob: string; shift: number; sheet_id: string; key_id: number; quarters: number; answers: (string | null)[] }>(sql`
    select m.applicant_id, c.reg_no, c.dob::text as dob, s.shift, m.sheet_id, m.key_id, m.quarters, s.answers
    from evaluation.marks m
    join evaluation.sheets s on s.id = m.sheet_id
    join evaluation.candidates c on c.applicant_id = m.applicant_id
    where m.normalisation_version = ${rev.normalisationVersion}`);

  let scoreMismatches = 0;
  const rows: ScoredRow[] = res.rows.map((r) => {
    const sc = scoreSheet(r.answers, keys.get(r.key_id)!);
    if (sc.quarters !== r.quarters) scoreMismatches++;
    return { applicantId: r.applicant_id, regNo: r.reg_no, dob: r.dob, shift: r.shift, sheetId: r.sheet_id, keyId: r.key_id, quarters: sc.quarters, wrong: sc.wrong, answers: r.answers };
  });
  const { merit, checksum } = computeMerit(rows, (norm.faults as NormalisationFault | null) ?? null);
  const match = checksum === rev.checksum;

  let restored = 0;
  if (match) {
    const [{ n }] = (await db.execute<{ n: number }>(sql`select count(*)::int as n from evaluation.result_entries where revision_no = ${revisionNo}`)).rows;
    if (n === 0) {
      const prev = revisionNo > 1 ? await db.select().from(resultEntries).where(eq(resultEntries.revisionNo, revisionNo - 1)) : [];
      const prevById = new Map(prev.map((p) => [p.applicantId, p]));
      await db.transaction(async (tx) => {
        for (let i = 0; i < merit.length; i += 5000) {
          await tx.insert(resultEntries).values(
            merit.slice(i, i + 5000).map((m) => ({
              revisionNo,
              applicantId: m.applicantId,
              regNo: m.regNo,
              shift: m.shift,
              quarters: m.quarters,
              normalised: m.normalised,
              wrong: m.wrong,
              rank: m.rank,
              selected: m.selected,
              departmentCode: m.departmentCode,
              changed: isChanged(m, prevById.get(m.applicantId)),
            })),
          );
        }
      });
      restored = merit.length;
    }
  }
  return { revisionNo, match, publishedChecksum: rev.checksum, rebuiltChecksum: checksum, entries: merit.length, scoreMismatches, restored };
}

export async function listRevisions() {
  const now = clock.nowMs();
  const rows = await db.select().from(resultRevisions).orderBy(asc(resultRevisions.revisionNo));
  return rows.map((r) => ({ ...r, published: r.publishAt.getTime() <= now }));
}
