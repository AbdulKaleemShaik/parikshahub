import { describe, expect, it } from 'vitest';
import { allocate, allocationChecksum, reallocate, type AllocCandidate, type Seat } from '../../src/services/exam/allocation';
import { rng } from '../../src/common/rng';

function makeSeats(spec: { district: number; centre: string; seats: number; ground: number }[]): Seat[] {
  const out: Seat[] = [];
  spec.forEach((c, i) => {
    for (const shift of [1, 2, 3]) {
      for (let n = 1; n <= c.seats; n++) {
        out.push({ centreId: i + 1, centreCode: c.centre, district: c.district, shift, seatNo: n, groundFloor: n <= c.ground });
      }
    }
  });
  return out;
}

const cand = (id: string, t: number, prefs: number[], groundFloor = false): AllocCandidate => ({ id, submittedAt: t, prefs, groundFloor });

function checkInvariants(seats: Seat[], candidates: AllocCandidate[], result: ReturnType<typeof allocate>) {
  const used = new Set<string>();
  for (const a of result.assignments) {
    const k = `${a.seat.centreCode}|${a.seat.shift}|${a.seat.seatNo}`;
    expect(used.has(k), `seat ${k} handed out twice`).toBe(false);
    used.add(k);
  }
  const placed = new Set(result.assignments.map((a) => a.applicantId));
  expect(placed.size).toBe(result.assignments.length); // nobody twice
  expect(placed.size + result.unallocated.length).toBe(candidates.length); // nobody lost
  const byId = new Map(candidates.map((c) => [c.id, c]));
  for (const a of result.assignments) {
    if (byId.get(a.applicantId)!.groundFloor) expect(a.seat.groundFloor).toBe(true);
  }
  expect(seats.length).toBeGreaterThanOrEqual(used.size);
}

describe('allocation', () => {
  const seats = makeSeats([
    { district: 1, centre: 'C0101', seats: 2, ground: 1 },
    { district: 2, centre: 'C0201', seats: 2, ground: 1 },
  ]);

  it('gives ground-floor seats to those who need them first, even if they applied last', () => {
    const cs = [cand('a', 1, [1, 2, 3]), cand('b', 2, [1, 2, 3]), cand('c', 3, [1, 2, 3]), cand('z', 99, [1, 2, 3], true)];
    const r = allocate(cs, seats);
    expect(r.assignments.find((a) => a.applicantId === 'z')!.seat.groundFloor).toBe(true);
    checkInvariants(seats, cs, r);
  });

  it('keeps ground-floor seats free by filling upper floors first', () => {
    const r = allocate([cand('a', 1, [1, 2, 3])], seats);
    expect(r.assignments[0].seat.groundFloor).toBe(false);
  });

  it('goes outside the preferences only when all three districts are full, and flags it', () => {
    const cs = Array.from({ length: 7 }, (_, i) => cand(`c${i}`, i, [1, 1, 1]));
    const r = allocate(cs, seats);
    expect(r.assignments.filter((a) => a.seat.district === 1)).toHaveLength(6);
    const outside = r.assignments.find((a) => a.seat.district === 2)!;
    expect(outside.outsidePreference).toBe(true);
    expect(outside.applicantId).toBe('c6'); // the latest applicant
  });

  it('reports who could not be seated instead of overfilling', () => {
    const cs = Array.from({ length: 20 }, (_, i) => cand(`c${i}`, i, [1, 2, 3]));
    const r = allocate(cs, seats);
    expect(r.assignments).toHaveLength(12);
    expect(r.unallocated).toHaveLength(8);
    checkInvariants(seats, cs, r);
  });

  it('spreads candidates across centres and shifts rather than filling one centre first', () => {
    const many = makeSeats([
      { district: 1, centre: 'C0101', seats: 10, ground: 0 },
      { district: 1, centre: 'C0102', seats: 10, ground: 0 },
    ]);
    const r = allocate(Array.from({ length: 6 }, (_, i) => cand(`c${i}`, i, [1, 2, 3])), many);
    const per = new Map<string, number>();
    for (const a of r.assignments) per.set(`${a.seat.centreCode}|${a.seat.shift}`, (per.get(`${a.seat.centreCode}|${a.seat.shift}`) ?? 0) + 1);
    expect([...per.values()]).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it('gives the same answer whatever order the input arrives in', () => {
    const r1 = rng(5);
    const cs = Array.from({ length: 300 }, (_, i) => cand(`id${i}`, r1.int(0, 50), [r1.int(1, 3), r1.int(1, 3), r1.int(1, 3)], r1.chance(0.05)));
    const big = makeSeats([1, 2, 3].map((d) => ({ district: d, centre: `C0${d}01`, seats: 40, ground: 6 })));
    const a = allocate(cs, big);
    const b = allocate([...cs].reverse(), [...big].reverse());
    const sum = (r: typeof a) => allocationChecksum(r.assignments.map((x) => ({ applicantId: x.applicantId, centreCode: x.seat.centreCode, shift: x.seat.shift, seatNo: x.seat.seatNo })));
    expect(sum(a)).toBe(sum(b));
  });
});

describe('re-seating after a centre is cancelled', () => {
  it('uses only free seats, keeps the shift and the district when it can', () => {
    const seats = makeSeats([
      { district: 1, centre: 'C0101', seats: 3, ground: 1 },
      { district: 1, centre: 'C0102', seats: 3, ground: 1 },
      { district: 2, centre: 'C0201', seats: 3, ground: 1 },
    ]);
    const cs = Array.from({ length: 6 }, (_, i) => cand(`c${i}`, i, [1, 2, 3]));
    const first = allocate(cs, seats);
    const moving = first.assignments.filter((a) => a.seat.centreCode === 'C0101');
    const taken = new Set(first.assignments.map((a) => `${a.seat.centreCode}|${a.seat.shift}|${a.seat.seatNo}`));
    const free = seats.filter((s) => s.centreCode !== 'C0101' && !taken.has(`${s.centreCode}|${s.shift}|${s.seatNo}`));
    const r = reallocate(
      moving.map((m) => ({ ...cs.find((c) => c.id === m.applicantId)!, oldDistrict: 1, oldShift: m.seat.shift })),
      free,
    );
    expect(r.unallocated).toEqual([]);
    for (const a of r.assignments) {
      const old = moving.find((m) => m.applicantId === a.applicantId)!;
      expect(a.seat.shift).toBe(old.seat.shift);
      expect(a.seat.district).toBe(1);
      expect(taken.has(`${a.seat.centreCode}|${a.seat.shift}|${a.seat.seatNo}`)).toBe(false);
    }
  });
});

describe('at full scale', () => {
  it('seats 9 lakh applicants into 30 districts in well under a minute', () => {
    const r = rng(2026);
    const spec = [];
    for (let d = 1; d <= 30; d++) for (let c = 1; c <= 15; c++) spec.push({ district: d, centre: `C${d}-${c}`, seats: r.int(600, 900), ground: 60 });
    const seats = makeSeats(spec);
    const cs: AllocCandidate[] = [];
    for (let i = 0; i < 900_000; i++) {
      const p = r.int(1, 30);
      cs.push(cand(`a${String(i).padStart(7, '0')}`, i, [p, ((p + 3) % 30) + 1, ((p + 11) % 30) + 1], r.chance(0.01)));
    }
    const started = Date.now();
    const result = allocate(cs, seats);
    const ms = Date.now() - started;
    expect(result.assignments.length + result.unallocated.length).toBe(900_000);
    expect(new Set(result.assignments.map((a) => `${a.seat.centreCode}|${a.seat.shift}|${a.seat.seatNo}`)).size).toBe(result.assignments.length);
    expect(ms).toBeLessThan(60_000);
    console.log(`allocated ${result.assignments.length} of 900000 onto ${seats.length} seats in ${ms} ms`);
  }, 120_000);
});
