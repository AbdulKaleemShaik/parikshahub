import { rng, type Rng } from '../src/common/rng';
import { api, as, forgetTokens, sim, sleep, waitFor } from './client';

// Building blocks for scenarios: put the system into a known state through
// its public API, repeatably from a seed.

interface Scale {
  applicants: number;
  centresPerDistrict: number;
  minSeats: number;
  maxSeats: number;
}

export const SCALES: Record<'tiny' | 'small' | 'medium' | 'full', Scale> = {
  // applicants, centres per district, seats per centre (min-max)
  tiny: { applicants: 300, centresPerDistrict: 1, minSeats: 6, maxSeats: 10 },
  small: { applicants: 1500, centresPerDistrict: 2, minSeats: 10, maxSeats: 20 },
  medium: { applicants: 20_000, centresPerDistrict: 3, minSeats: 80, maxSeats: 160 },
  full: { applicants: 900_000, centresPerDistrict: 15, minSeats: 200, maxSeats: 1200 },
};
export type ScaleName = keyof typeof SCALES;

export interface Ctx {
  seed: number;
  rng: Rng;
  scale: ScaleName;
  log: (msg: string, extra?: unknown) => void;
}

export function makeCtx(seed: number, scale: ScaleName, quiet = false): Ctx {
  return {
    seed,
    rng: rng(seed),
    scale,
    log: (msg, extra) => {
      if (!quiet) console.log(`  · ${msg}${extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
    },
  };
}

const SERVICES = ['applicant', 'payment', 'exam', 'evaluation', 'query', 'notification'];

export async function resetAll() {
  const admin = await as('admin');
  for (const s of SERVICES) await api.post(`/api/${s}/ops/reset`, {}, admin);
  await api.post('/api/query/clock', { reset: true }, admin);
  await sim.post('/sim/reset');
  forgetTokens();
  // let the clock offset propagate to every process
  await sleep(600);
}

export async function setClock(atIso: string) {
  return api.post('/api/query/clock', { at: atIso }, await as('admin'));
}
export async function advanceClock(ms: number) {
  return api.post('/api/query/clock', { advanceMs: ms }, await as('admin'));
}
export async function now(): Promise<Date> {
  return new Date((await api.get('/api/query/clock')).now);
}

// ---------------------------------------------------------------------------
// Centres and applicants
// ---------------------------------------------------------------------------

export async function seedCentres(ctx: Ctx, opts: Partial<(typeof SCALES)['small']> = {}) {
  const s = { ...SCALES[ctx.scale], ...opts };
  const r = rng(ctx.seed + 1);
  const centres = [];
  for (let d = 1; d <= 30; d++) {
    for (let n = 1; n <= s.centresPerDistrict; n++) {
      const seats = r.int(s.minSeats, s.maxSeats);
      centres.push({
        code: `C${String(d).padStart(2, '0')}${String(n).padStart(2, '0')}`,
        name: `Govt. High School No. ${n}, District ${d}`,
        district: d,
        seats,
        groundFloorSeats: Math.max(2, Math.ceil(seats * 0.15)),
      });
    }
  }
  const controller = await as('controller');
  for (let i = 0; i < centres.length; i += 100) {
    await api.post('/api/exam/admin/centres/bulk', { centres: centres.slice(i, i + 100) }, controller);
  }
  const totalSeats = centres.reduce((a, c) => a + c.seats * 3, 0);
  ctx.log(`seeded ${centres.length} centres, ${totalSeats} seats`);
  return { centres, totalSeats };
}

export async function seedApplicants(ctx: Ctx, count = SCALES[ctx.scale].applicants) {
  const admin = await as('admin');
  for (let done = 0; done < count; done += 50_000) {
    await api.post('/api/applicant/admin/bulk', { count: Math.min(50_000, count - done), seed: ctx.seed + done }, admin);
  }
  await waitFor(`exam service to know ${count} candidates`, async () => (await api.get('/api/exam/admin/summary', admin)).candidates >= count, 600_000);
  ctx.log(`seeded ${count} applicants (fee waived fixture)`);
}

let phoneCounter = 0;
// A real candidate, through the public registration endpoint, with a login.
export async function registerCandidate(ctx: Ctx, overrides: Record<string, unknown> = {}) {
  phoneCounter++;
  const phone = `8${String((ctx.seed * 7919 + phoneCounter) % 1_000_000_000).padStart(9, '0')}`;
  const prefs = new Set<number>();
  while (prefs.size < 3) prefs.add(ctx.rng.int(1, 30));
  const body = {
    name: `Test Candidate ${phoneCounter}`,
    dob: `199${ctx.rng.int(0, 9)}-0${ctx.rng.int(1, 9)}-1${ctx.rng.int(0, 9)}`,
    phone,
    password: 'candidate@123',
    districtPrefs: [...prefs],
    ...overrides,
  };
  const res = await api.post('/api/applicant/applications', body);
  return { ...res, dob: body.dob as string, token: res.token as string };
}

// ---------------------------------------------------------------------------
// Allocation and admit cards
// ---------------------------------------------------------------------------

export async function runAllocation(ctx: Ctx, force = false) {
  const controller = await as('controller');
  const { runId } = await api.post('/api/exam/admin/allocation/run', { force }, controller);
  const run = await waitFor(
    'allocation run',
    async () => {
      const r = await api.get(`/api/exam/admin/allocation/runs/${runId}`, controller);
      return ['completed', 'identical', 'rejected'].includes(r.status) ? r : null;
    },
    900_000,
  );
  ctx.log(`allocation ${run.status}`, { allocated: run.allocated, unallocated: run.unallocated, checksum: run.checksum?.slice(0, 12) });
  return run;
}

// Wait until every downstream read model has caught up with the allocation.
export async function waitForSeatsEverywhere(count: number) {
  const admin = await as('admin');
  await waitFor('query read model to have seats', async () => (await api.get('/api/query/admin/overview', admin)).seated >= count, 300_000);
}

export async function releaseCards(ctx: Ctx) {
  const controller = await as('controller');
  const release = await api.post('/api/exam/admin/admit-cards/release', {}, controller);
  ctx.log(`admit card release queued`, release);
  return release;
}

export async function waitForCards(ctx: Ctx, timeoutMs = 600_000) {
  const controller = await as('controller');
  const done = await waitFor(
    'all admit cards generated',
    async () => {
      const s = await api.get('/api/exam/admin/summary', controller);
      return s.cards_queued === 0 && s.cards_ready > 0 ? s : null;
    },
    timeoutMs,
    1000,
  );
  ctx.log(`admit cards ready`, { ready: done.cards_ready, revoked: done.cards_revoked });
  return done;
}

export async function allocations(): Promise<{ regNo: string; applicantId: string; centreCode: string; district: number; shift: number; seatNo: number }[]> {
  const controller = await as('controller');
  const out = [];
  for (let offset = 0; ; offset += 10_000) {
    const page = await api.get(`/api/exam/admin/allocations?offset=${offset}&limit=10000`, controller);
    out.push(...page);
    if (page.length < 10_000) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// The exam itself: keys, answers, attendance, scanning
// ---------------------------------------------------------------------------

const OPTS = ['A', 'B', 'C', 'D'];

export interface KeySet {
  // the truth per shift: index q-1 -> option
  truth: Record<number, string[]>;
}

export function makeTruth(seed: number): KeySet {
  const r = rng(seed + 99);
  const truth: Record<number, string[]> = {};
  for (const s of [1, 2, 3]) truth[s] = Array.from({ length: 150 }, () => r.pick(OPTS));
  return { truth };
}

export function keyItems(options: string[], tweak: { change?: Record<number, string[]>; drop?: number[] } = {}) {
  return options.map((opt, i) => {
    const q = i + 1;
    if (tweak.drop?.includes(q)) return { q, correct: [], dropped: true };
    return { q, correct: tweak.change?.[q] ?? [opt], dropped: false };
  });
}

// A provisional key that is wrong on a few questions (later fixed).
export function provisionalTweak(truth: string[]) {
  const wrongOf = (q: number) => [OPTS[(OPTS.indexOf(truth[q - 1]) + 1) % 4]];
  return { change: { 10: wrongOf(10), 20: wrongOf(20), 30: wrongOf(30) } };
}

export interface SheetPlan {
  sheetId: string;
  regNo: string;
  shift: number;
  centreCode: string;
  district: number;
  answers: (string | null)[];
  faint?: number[];
  regConfidence?: number;
  corrupt?: boolean;
}

export function planSheets(ctx: Ctx, seats: Awaited<ReturnType<typeof allocations>>, keys: KeySet, opts: { unreadable?: number; corrupt?: number; absent?: Set<string> } = {}): SheetPlan[] {
  const r = rng(ctx.seed + 5);
  const present = seats.filter((s) => !opts.absent?.has(s.regNo));
  const plans = present.map<SheetPlan>((s) => {
    const skill = 0.25 + r.next() * 0.65;
    const answers = keys.truth[s.shift].map((opt) => {
      if (r.chance(0.12)) return null;
      return r.chance(skill) ? opt : r.pick(OPTS.filter((o) => o !== opt));
    });
    return { sheetId: `SH${s.shift}-${s.regNo.slice(-7)}`, regNo: s.regNo, shift: s.shift, centreCode: s.centreCode, district: s.district, answers };
  });
  // Some sheets the machine cannot read: faint marks or a smudged reg number.
  for (let i = 0; i < Math.min(opts.unreadable ?? 0, plans.length); i++) {
    const p = plans[(i * 7919) % plans.length];
    if (i % 2 === 0) p.faint = [r.int(1, 150)];
    else p.regConfidence = 0.4;
    if (p.faint && !p.answers[p.faint[0] - 1]) p.answers[p.faint[0] - 1] = 'B';
  }
  for (let i = 0; i < Math.min(opts.corrupt ?? 0, plans.length); i++) {
    plans[(i * 104_729 + 13) % plans.length].corrupt = true;
  }
  return plans;
}

export async function recordAttendance(seats: Awaited<ReturnType<typeof allocations>>, absent: Set<string>, recordedAt: string) {
  const controller = await as('controller');
  const byCentreShift = new Map<string, typeof seats>();
  for (const s of seats) {
    const k = `${s.centreCode}|${s.shift}`;
    byCentreShift.set(k, [...(byCentreShift.get(k) ?? []), s]);
  }
  for (const [k, list] of byCentreShift) {
    const [centreCode, shift] = k.split('|');
    for (let i = 0; i < list.length; i += 5000) {
      await api.post(
        '/api/exam/attendance',
        { centreCode, shift: Number(shift), records: list.slice(i, i + 5000).map((s) => ({ regNo: s.regNo, status: absent.has(s.regNo) ? 'absent' : 'present', recordedAt })) },
        controller,
      );
    }
  }
}

// Each district's hub uploads its sheets, one batch per shift.
export async function uploadSheets(plans: SheetPlan[], opts: { breakAfter?: number; batchSuffix?: string } = {}) {
  const byBatch = new Map<string, SheetPlan[]>();
  for (const p of plans) {
    const hub = `HUB${String(p.district).padStart(2, '0')}`;
    const k = `${hub}|S${p.shift}${opts.batchSuffix ?? ''}`;
    byBatch.set(k, [...(byBatch.get(k) ?? []), p]);
  }
  const results = [];
  for (const [k, list] of byBatch) {
    const [hubId, batchRef] = k.split('|');
    for (let i = 0; i < list.length; i += 2000) {
      results.push(
        await sim.post('/hub/upload', {
          hubId,
          batchRef: `${batchRef}-${Math.floor(i / 2000)}`,
          sheets: list.slice(i, i + 2000).map(({ district: _d, centreCode: _c, ...s }) => s),
          breakAfter: opts.breakAfter,
        }),
      );
    }
  }
  return results;
}

export async function sheetStats() {
  return api.get('/api/evaluation/review/stats', await as('controller'));
}

export async function waitForSheetsRead(expected: number, timeoutMs = 600_000) {
  return waitFor(
    `${expected} sheets processed`,
    async () => {
      const s = await sheetStats();
      const total = Object.values(s as Record<string, number>).reduce((a, b) => a + b, 0);
      return total >= expected && !s.received ? s : null;
    },
    timeoutMs,
    1000,
  );
}

// Reviewers clear the manual queue, typing in what they see.
export async function clearReviewQueue(plans: SheetPlan[]) {
  const reviewer = await as('reviewer');
  const byId = new Map(plans.map((p) => [p.sheetId, p]));
  let n = 0;
  for (;;) {
    const res = await fetch(`${process.env.PH_URL ?? 'http://localhost:8080'}/api/evaluation/review/claim`, { method: 'POST', headers: { authorization: `Bearer ${reviewer}` } });
    if (res.status === 204) break;
    const item = (await res.json()) as { id: string };
    const plan = byId.get(item.id);
    if (!plan) throw new Error(`review item ${item.id} not in plan`);
    await api.post(`/api/evaluation/review/sheets/${item.id}`, { regNo: plan.regNo, answers: plan.answers }, reviewer);
    n++;
  }
  return n;
}

export async function publishKey(shift: number, stage: 'provisional' | 'final', items: ReturnType<typeof keyItems>, reason: string, autoPrepare?: { publishAt: string; reason: string }) {
  return api.post('/api/evaluation/keys', { shift, stage, items, reason, autoPrepare }, await as('expert'));
}

export async function waitForScoringIdle(timeoutMs = 600_000) {
  const expert = await as('expert');
  return waitFor('all scoring runs completed', async () => {
    const runs = await api.get('/api/evaluation/score-runs', expert);
    return runs.every((r: { status: string }) => r.status === 'completed') ? runs : null;
  }, timeoutMs, 1000);
}

// The publication minute: whole minute, at least two minutes ahead.
export async function nextPublishMinute(minutesAhead = 3) {
  const t = await now();
  return new Date(Math.ceil(t.getTime() / 60_000) * 60_000 + minutesAhead * 60_000).toISOString();
}

export async function prepareResults(publishAt: string, reason: string, fault?: { shift: number; meanOffset: number }) {
  const admin = await as('admin');
  const { requestId } = await api.post('/api/evaluation/results/prepare', { publishAt, reason, fault }, admin);
  return waitFor('results prepared', async () => {
    const r = await api.get(`/api/evaluation/results/requests/${requestId}`, admin);
    return r.status === 'prepared' ? r.revision : null;
  }, 600_000);
}

export async function waitForRevisionStaged(revisionNo: number) {
  const admin = await as('admin');
  return waitFor(`revision ${revisionNo} staged in read model`, async () => {
    const o = await api.get('/api/query/admin/overview', admin);
    return o.revisions.some((r: { revisionNo: number }) => r.revisionNo === revisionNo);
  }, 300_000);
}

// ---------------------------------------------------------------------------
// A whole cycle up to "exam taken, provisional keys out", reused by several
// scenarios.
// ---------------------------------------------------------------------------

export async function cycleToExamTaken(ctx: Ctx, opts: { unreadable?: number; corrupt?: number; absentRatio?: number } = {}) {
  await seedCentres(ctx);
  await seedApplicants(ctx);
  const run = await runAllocation(ctx);
  await waitForSeatsEverywhere(run.allocated);
  const seats = await allocations();
  const keys = makeTruth(ctx.seed);
  const absent = new Set(seats.filter((_, i) => i % Math.max(2, Math.round(1 / (opts.absentRatio ?? 0.02))) === 1).map((s) => s.regNo));
  await recordAttendance(seats, absent, (await now()).toISOString());
  const plans = planSheets(ctx, seats, keys, { unreadable: opts.unreadable, corrupt: opts.corrupt, absent });
  await uploadSheets(plans);
  ctx.log(`uploaded ${plans.length} sheets (${absent.size} absent)`);
  for (const s of [1, 2, 3]) {
    await publishKey(s, 'provisional', keyItems(keys.truth[s], provisionalTweak(keys.truth[s])), 'Provisional key');
  }
  return { seats, keys, plans, absent };
}

export async function finalKeysAndPublish(ctx: Ctx, keys: KeySet, tweak: { change?: Record<number, string[]>; drop?: number[] } = { drop: [40] }) {
  for (const s of [1, 2, 3]) await publishKey(s, 'final', keyItems(keys.truth[s], tweak), 'Final key after objections');
  await waitForScoringIdle();
  const publishAt = await nextPublishMinute();
  const rev = await prepareResults(publishAt, 'Final result');
  ctx.log(`revision ${rev.revisionNo} prepared for ${publishAt}`, { entries: rev.entryCount });
  await waitForRevisionStaged(rev.revisionNo);
  return { rev, publishAt };
}
