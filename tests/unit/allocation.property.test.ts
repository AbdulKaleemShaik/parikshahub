import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { allocate, reallocate, type AllocCandidate, type Seat } from '../../src/services/exam/allocation';

// Invariants 2 and 3 under random sequences of operations, against the
// allocation rules in memory: the same code the exam service runs.
//
// A random "exam office" history: applicants come in, allocation runs,
// centres get cancelled (candidates re-seated into free seats only),
// allocation is re-run. After every step:
//   I2  no seat is given twice; nobody sits in a cancelled centre;
//       ground-floor needs are met
//   I3  every candidate holds exactly one seat or is reported unplaced;
//       re-running on the same input gives the same answer

const centreArb = fc.record({ district: fc.integer({ min: 1, max: 4 }), seats: fc.integer({ min: 1, max: 6 }), ground: fc.integer({ min: 0, max: 3 }) });
const candidateArb = fc.record({
  submittedAt: fc.integer({ min: 0, max: 30 }), // collisions on purpose: tie-breaks matter
  prefs: fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 3, maxLength: 3 }),
  groundFloor: fc.boolean(),
});

type CandidateInput = typeof candidateArb extends fc.Arbitrary<infer T> ? T : never;
type Op = { kind: 'apply'; candidate: CandidateInput } | { kind: 'allocate' } | { kind: 'cancel'; pick: number };
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: candidateArb.map((candidate) => ({ kind: 'apply' as const, candidate })) },
  { weight: 2, arbitrary: fc.constant({ kind: 'allocate' as const }) },
  { weight: 1, arbitrary: fc.nat().map((pick) => ({ kind: 'cancel' as const, pick })) },
);

const seatKey = (s: Seat) => `${s.centreCode}|${s.shift}|${s.seatNo}`;

describe('allocation invariants under random sequences', () => {
  it('holds I2 and I3 after every step', () => {
    fc.assert(
      fc.property(fc.array(centreArb, { minLength: 1, maxLength: 6 }), fc.array(opArb, { minLength: 1, maxLength: 40 }), (centres, ops) => {
        const seats: Seat[] = [];
        centres.forEach((c, i) => {
          for (const shift of [1, 2, 3]) for (let n = 1; n <= c.seats; n++) seats.push({ centreId: i, centreCode: `C${i}`, district: c.district, shift, seatNo: n, groundFloor: n <= c.ground });
        });
        const cancelled = new Set<string>();
        const candidates: AllocCandidate[] = [];
        let seated = new Map<string, Seat>(); // applicantId -> seat
        let unplaced = new Set<string>();
        let allocated = false;
        let included = new Set<string>();
        let seq = 0;

        const check = () => {
          const used = new Set<string>();
          for (const s of seated.values()) {
            expect(used.has(seatKey(s))).toBe(false);
            used.add(seatKey(s));
            expect(cancelled.has(s.centreCode)).toBe(false);
          }
          for (const c of candidates) {
            // Everyone included in the last run: exactly one seat, or reported unplaced.
            if (included.has(c.id)) expect(seated.has(c.id) !== unplaced.has(c.id)).toBe(true);
            const s = seated.get(c.id);
            if (s && c.groundFloor) expect(s.groundFloor).toBe(true);
          }
        };

        for (const op of ops) {
          if (op.kind === 'apply') {
            candidates.push({ id: `x${String(seq++).padStart(4, '0')}`, ...op.candidate });
          } else if (op.kind === 'allocate') {
            const live = seats.filter((s) => !cancelled.has(s.centreCode));
            const r = allocate(candidates, live);
            // I3: deterministic, whatever order the rows come in
            const again = allocate([...candidates].reverse(), [...live].reverse());
            expect(again.assignments.map((a) => [a.applicantId, seatKey(a.seat)])).toEqual(r.assignments.map((a) => [a.applicantId, seatKey(a.seat)]));
            seated = new Map(r.assignments.map((a) => [a.applicantId, a.seat]));
            unplaced = new Set(r.unallocated);
            allocated = true;
            included = new Set(candidates.map((c) => c.id));
            for (const c of candidates) expect(seated.has(c.id) || unplaced.has(c.id)).toBe(true);
          } else if (allocated) {
            const open = [...new Set(seats.map((s) => s.centreCode))].filter((c) => !cancelled.has(c));
            if (open.length <= 1) continue;
            const code = open[op.pick % open.length];
            cancelled.add(code);
            const moving = [...seated.entries()].filter(([, s]) => s.centreCode === code);
            const taken = new Set([...seated.values()].map(seatKey));
            const free = seats.filter((s) => !cancelled.has(s.centreCode) && !taken.has(seatKey(s)));
            const before = new Map(seated);
            const r = reallocate(
              moving.map(([id, s]) => ({ ...candidates.find((c) => c.id === id)!, oldDistrict: s.district, oldShift: s.shift })),
              free,
            );
            for (const [id] of moving) seated.delete(id);
            for (const a of r.assignments) seated.set(a.applicantId, a.seat);
            for (const id of r.unallocated) unplaced.add(id);
            // nobody outside the cancelled centre moved
            for (const [id, s] of before) if (s.centreCode !== code) expect(seated.get(id)).toBe(s);
          }
          check();
        }
      }),
      { numRuns: 300, seed: 20261206 },
    );
  });
});
