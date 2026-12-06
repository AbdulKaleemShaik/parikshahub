import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { api, as, sim, waitFor } from '../../scenarios/client';
import { allocations, makeCtx, makeTruth, planSheets, resetAll, runAllocation, seedApplicants, seedCentres, sheetStats, uploadSheets, waitForSeatsEverywhere, type SheetPlan } from '../../scenarios/fixtures';
import { checkInvariants } from '../../scenarios/invariants';

// Invariants 2-4 under random sequences of real API calls against the
// running system: uploads (duplicate, re-scanned, corrupt, after a broken
// connection), attendance arriving in any order, centre cancellations and
// allocation re-runs, in whatever order fast-check picks. After the sequence
// the services' own invariant checks must all pass, and their numbers must
// agree with what we sent.

type Action =
  | { kind: 'upload'; idx: number; variant: 'normal' | 'again' | 'rescan' | 'corrupt' | 'broken' }
  | { kind: 'attendance'; idx: number; status: 'present' | 'absent'; minutes: number }
  | { kind: 'cancel'; pick: number }
  | { kind: 'rerun' };

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant('upload' as const), idx: fc.nat(), variant: fc.constantFrom('normal', 'again', 'rescan', 'corrupt', 'broken') }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('attendance' as const), idx: fc.nat(), status: fc.constantFrom('present', 'absent'), minutes: fc.integer({ min: 0, max: 240 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('cancel' as const), pick: fc.nat() }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'rerun' as const }) },
);

beforeAll(async () => {
  await waitFor('platform', async () => (await api.get('/api/query/clock')).now, 120_000, 1000);
}, 130_000);

describe('invariants 2-4 under random action sequences (live stack)', () => {
  it('hold whatever order things happen in', async () => {
    let run = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(actionArb, { minLength: 10, maxLength: 30 }), async (actions) => {
        run++;
        const ctx = makeCtx(7000 + run, 'tiny', true);
        await resetAll();
        await seedCentres(ctx, { minSeats: 4, maxSeats: 6 });
        await seedApplicants(ctx, 150);
        const first = await runAllocation(ctx);
        await waitForSeatsEverywhere(first.allocated);
        let seats = await allocations();
        const plans: SheetPlan[] = planSheets(ctx, seats, makeTruth(ctx.seed));
        const controller = await as('controller');
        const base = Date.parse('2027-02-13T04:00:00Z');

        for (const a of actions) {
          if (a.kind === 'upload') {
            const p = plans[a.idx % plans.length];
            const variant = a.variant === 'rescan' ? { ...p, answers: p.answers.map((x, i) => (i === 0 ? (x === 'A' ? 'B' : 'A') : x)) } : p;
            await uploadSheets([{ ...variant, corrupt: a.variant === 'corrupt' }], { breakAfter: a.variant === 'broken' ? 0 : undefined, batchSuffix: `-${a.variant}` });
          } else if (a.kind === 'attendance') {
            const p = plans[a.idx % plans.length];
            const seat = seats.find((s) => s.regNo === p.regNo);
            if (!seat) continue;
            await api.post('/api/exam/attendance', { centreCode: seat.centreCode, shift: seat.shift, records: [{ regNo: p.regNo, status: a.status, recordedAt: new Date(base + a.minutes * 60_000).toISOString() }] }, controller);
          } else if (a.kind === 'cancel') {
            const open = [...new Set(seats.map((s) => s.centreCode))];
            if (open.length < 10) continue;
            await api.post(`/api/exam/admin/centres/${open[a.pick % open.length]}/cancel`, { reason: 'random cancellation' }, controller);
            seats = await allocations();
          } else {
            await api.post('/api/exam/admin/allocation/run', { force: false }, controller);
          }
        }

        // Let workers drain, then ask every service whether its invariants hold.
        await waitFor('sheets settled', async () => {
          const s = await sheetStats();
          return !s.received;
        }, 120_000);
        const failed = (await checkInvariants()).filter((c) => !c.ok);
        expect(failed, JSON.stringify({ actions, failed }, null, 2)).toEqual([]);
        // Sheets never multiply: at most one counted row per sheet id we sent.
        const stats = await sheetStats();
        const counted = (stats.read ?? 0) + (stats.flagged_absent ?? 0) + (stats.needs_review ?? 0);
        expect(counted).toBeLessThanOrEqual(new Set(plans.map((p) => p.sheetId)).size);
        // The simulators agree nobody was charged or messaged twice (sanity).
        expect((await sim.get('/gateway/ledger')).overchargedExamFee).toEqual([]);
      }),
      { numRuns: Number(process.env.PROPERTY_RUNS ?? 4), seed: Number(process.env.PROPERTY_SEED ?? 20261206), endOnFailure: true },
    );
  }, 1_800_000);
});
