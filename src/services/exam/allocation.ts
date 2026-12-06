import { createHash } from 'node:crypto';

// Seat allocation. Pure functions, no I/O: given the same candidates and
// seats they always return the same answer (invariant 3), and they can be
// tested at full scale in memory.
//
// Rules (docs/solution.md, "Allocation"):
//   1. Candidates who need a ground-floor seat (disability or scribe) are
//      placed first, in application-time order, on ground-floor seats only.
//   2. Everyone else, in application-time order, gets their first district
//      preference that still has a seat (upper floors first, so ground-floor
//      seats stay free for as long as possible).
//   3. If none of the three preferred districts has a seat, the candidate is
//      placed in the lowest-numbered district that does, and flagged.
//   Ties in application time are broken by applicant id.
// Within a district, seats are handed out as seat 1 of every centre, then
// seat 2, and so on, rotating through the shifts. Centres and shifts fill
// evenly instead of one centre filling completely first.

export const SHIFT_IDS = [1, 2, 3] as const;

export interface AllocCandidate {
  id: string;
  submittedAt: number; // epoch ms
  prefs: number[]; // three district ids
  groundFloor: boolean;
}

export interface Seat {
  centreId: number;
  centreCode: string;
  district: number;
  shift: number;
  seatNo: number;
  groundFloor: boolean;
}

export interface Assignment {
  applicantId: string;
  seat: Seat;
  outsidePreference: boolean;
}

export interface AllocationResult {
  assignments: Assignment[];
  unallocated: string[];
}

export function compareSeats(a: Seat, b: Seat) {
  return a.seatNo - b.seatNo || a.shift - b.shift || (a.centreCode < b.centreCode ? -1 : a.centreCode > b.centreCode ? 1 : 0);
}

export function compareCandidates(a: AllocCandidate, b: AllocCandidate) {
  return a.submittedAt - b.submittedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

type Floor = 'ground' | 'upper';

// Free seats, grouped by district / shift / floor, each list in hand-out order.
export class SeatPool {
  private lists = new Map<string, { seats: Seat[]; next: number }>();
  readonly districts: number[];

  constructor(seats: Seat[]) {
    const sorted = [...seats].sort(compareSeats);
    const districts = new Set<number>();
    for (const s of sorted) {
      districts.add(s.district);
      const key = this.key(s.district, s.shift, s.groundFloor ? 'ground' : 'upper');
      let list = this.lists.get(key);
      if (!list) this.lists.set(key, (list = { seats: [], next: 0 }));
      list.seats.push(s);
    }
    this.districts = [...districts].sort((a, b) => a - b);
  }

  private key(district: number, shift: number, floor: Floor) {
    return `${district}|${shift}|${floor}`;
  }

  private peek(key: string): Seat | undefined {
    const l = this.lists.get(key);
    return l && l.next < l.seats.length ? l.seats[l.next] : undefined;
  }

  // Next free seat in a district on the given floor; in one shift if given,
  // otherwise whichever shift's next seat comes first in hand-out order.
  take(district: number, floor: Floor, shift?: number): Seat | undefined {
    const shifts = shift ? [shift] : SHIFT_IDS;
    let bestKey: string | undefined;
    let best: Seat | undefined;
    for (const s of shifts) {
      const k = this.key(district, s, floor);
      const head = this.peek(k);
      if (head && (!best || compareSeats(head, best) < 0)) {
        best = head;
        bestKey = k;
      }
    }
    if (bestKey) this.lists.get(bestKey)!.next++;
    return best;
  }

  // Upper floor first, then whatever ground-floor seats are left.
  takeAny(district: number, shift?: number): Seat | undefined {
    return this.take(district, 'upper', shift) ?? this.take(district, 'ground', shift);
  }
}

function place(pool: SeatPool, c: AllocCandidate, shift?: number): { seat: Seat; outside: boolean } | undefined {
  const pick = (d: number) => (c.groundFloor ? pool.take(d, 'ground', shift) : pool.takeAny(d, shift));
  for (const d of c.prefs) {
    const seat = pick(d);
    if (seat) return { seat, outside: false };
  }
  for (const d of pool.districts) {
    const seat = pick(d);
    if (seat) return { seat, outside: true };
  }
  return undefined;
}

export function allocate(candidates: AllocCandidate[], seats: Seat[]): AllocationResult {
  const pool = new SeatPool(seats);
  const ordered = [...candidates].sort(compareCandidates);
  const assignments: Assignment[] = [];
  const unallocated: string[] = [];

  for (const pass of [true, false]) {
    for (const c of ordered) {
      if (c.groundFloor !== pass) continue;
      const placed = place(pool, c);
      if (placed) assignments.push({ applicantId: c.id, seat: placed.seat, outsidePreference: placed.outside });
      else unallocated.push(c.id);
    }
  }
  return { assignments, unallocated };
}

export interface DisplacedCandidate extends AllocCandidate {
  oldDistrict: number;
  oldShift: number;
}

// Re-seat candidates from a cancelled centre using only free seats, so
// nobody else moves. Each candidate keeps their shift if possible (they
// planned travel for that day), preferring the cancelled centre's district,
// then their own preferences; only then a different shift.
export function reallocate(displaced: DisplacedCandidate[], freeSeats: Seat[]): AllocationResult {
  const pool = new SeatPool(freeSeats);
  const ordered = [...displaced].sort(compareCandidates);
  const assignments: Assignment[] = [];
  const unallocated: string[] = [];

  for (const pass of [true, false]) {
    for (const c of ordered) {
      if (c.groundFloor !== pass) continue;
      const withOld = { ...c, prefs: [c.oldDistrict, ...c.prefs.filter((d) => d !== c.oldDistrict)] };
      const placed = place(pool, withOld, c.oldShift) ?? place(pool, withOld);
      if (placed) {
        const outside = !c.prefs.includes(placed.seat.district) && placed.seat.district !== c.oldDistrict;
        assignments.push({ applicantId: c.id, seat: placed.seat, outsidePreference: outside });
      } else {
        unallocated.push(c.id);
      }
    }
  }
  return { assignments, unallocated };
}

export function allocationChecksum(assignments: { applicantId: string; centreCode: string; shift: number; seatNo: number }[]) {
  const lines = assignments
    .map((a) => `${a.applicantId}:${a.centreCode}:${a.shift}:${a.seatNo}`)
    .sort();
  const h = createHash('sha256');
  for (const l of lines) h.update(l).update('\n');
  return h.digest('hex');
}
