import { meritChecksum } from '../../common/checksum';
import type { Department } from '../../common/reference';

// Scoring, normalisation and merit. Pure functions only.
//
// Marks are kept as integer quarter-marks (+4 correct, -1 wrong) so totals,
// means and variances are exact and independent of row order. That is what
// lets a deleted merit list be rebuilt bit-for-bit (scenario 18).

export interface KeyItem {
  q: number;
  correct: string[]; // one or more accepted options
  dropped: boolean;
}

// Outcome per question: C correct, W wrong, B blank, D dropped (everyone +1).
export type Outcome = 'C' | 'W' | 'B' | 'D';

export interface SheetScore {
  quarters: number;
  correct: number;
  wrong: number;
  blank: number;
  dropped: number;
  outcomes: string; // one character per question
}

export function outcomeFor(answer: string | null, item: KeyItem): Outcome {
  if (item.dropped) return 'D';
  if (!answer) return 'B';
  // More than one bubble filled counts as a wrong answer.
  if (answer.length > 1) return 'W';
  return item.correct.includes(answer) ? 'C' : 'W';
}

const QUARTERS: Record<Outcome, number> = { C: 4, W: -1, B: 0, D: 4 };

export function scoreSheet(answers: (string | null)[], key: KeyItem[]): SheetScore {
  let quarters = 0;
  const counts = { C: 0, W: 0, B: 0, D: 0 };
  let outcomes = '';
  for (const item of key) {
    const o = outcomeFor(answers[item.q - 1] ?? null, item);
    quarters += QUARTERS[o];
    counts[o]++;
    outcomes += o;
  }
  return { quarters, correct: counts.C, wrong: counts.W, blank: counts.B, dropped: counts.D, outcomes };
}

export const rawMarks = (quarters: number) => quarters / 4;

// ---------------------------------------------------------------------------
// Normalisation
// normalised = (raw - shift mean) / shift sd * overall sd + overall mean
// Population standard deviation. Rounded to 2 decimals, half away from zero.
// ---------------------------------------------------------------------------

export interface Stats {
  n: number;
  mean: number;
  sd: number;
}

export interface NormalisationParams {
  shifts: Record<string, Stats>;
  overall: Stats;
}

function stats(quarters: number[]): Stats {
  const n = quarters.length;
  if (n === 0) return { n: 0, mean: 0, sd: 0 };
  let sum = 0;
  let sumSq = 0;
  for (const q of quarters) {
    sum += q;
    sumSq += q * q;
  }
  // Exact integer sums; one division at the end.
  const mean = sum / n / 4;
  const variance = (n * sumSq - sum * sum) / (n * n) / 16;
  return { n, mean, sd: Math.sqrt(Math.max(0, variance)) };
}

export function computeParams(byShift: Map<number, number[]>): NormalisationParams {
  const shifts: Record<string, Stats> = {};
  const all: number[] = [];
  for (const [shift, qs] of [...byShift.entries()].sort((a, b) => a[0] - b[0])) {
    shifts[String(shift)] = stats(qs);
    all.push(...qs);
  }
  return { shifts, overall: stats(all) };
}

export function round2(x: number) {
  const r = Math.round(Math.abs(x) * 100 + 1e-9) / 100;
  return x < 0 ? -r : r;
}

export function normalise(rawQuarters: number, shift: Stats, overall: Stats): number {
  // A shift where everybody scored the same carries no information about
  // relative difficulty: everyone in it gets the overall mean.
  if (shift.sd === 0) return round2(overall.mean);
  return round2(((rawQuarters / 4 - shift.mean) / shift.sd) * overall.sd + overall.mean);
}

// ---------------------------------------------------------------------------
// Merit and selection
// ---------------------------------------------------------------------------

export interface MeritInput {
  applicantId: string;
  regNo: string;
  shift: number;
  sheetId: string;
  keyId: number;
  quarters: number;
  wrong: number;
  dob: string; // YYYY-MM-DD
  normalised: number;
}

export interface MeritEntry extends MeritInput {
  rank: number;
  selected: boolean;
  departmentCode: string | null;
}

// Higher normalised marks first; then fewer wrong answers; then the older
// candidate (earlier date of birth). The brief stops there; registration
// number is our last resort so ranks are always strict (docs/solution.md).
export function compareMerit(a: MeritInput, b: MeritInput) {
  return (
    b.normalised - a.normalised ||
    a.wrong - b.wrong ||
    (a.dob < b.dob ? -1 : a.dob > b.dob ? 1 : 0) ||
    (a.regNo < b.regNo ? -1 : a.regNo > b.regNo ? 1 : 0)
  );
}

// Posts are handed out in merit order, rotating through departments that
// still have vacancies (a fixed roster, so it is reproducible).
export function postSlots(roster: Department[]): string[] {
  const left = new Map(roster.map((d) => [d.code, d.posts]));
  const order = [...roster].sort((a, b) => (a.code < b.code ? -1 : 1)).map((d) => d.code);
  const slots: string[] = [];
  let any = true;
  while (any) {
    any = false;
    for (const code of order) {
      const n = left.get(code)!;
      if (n > 0) {
        slots.push(code);
        left.set(code, n - 1);
        any = true;
      }
    }
  }
  return slots;
}

export function buildMerit(inputs: MeritInput[], roster: Department[]): MeritEntry[] {
  const slots = postSlots(roster);
  return [...inputs].sort(compareMerit).map((m, i) => ({
    ...m,
    rank: i + 1,
    selected: i < slots.length,
    departmentCode: i < slots.length ? slots[i] : null,
  }));
}

export { meritChecksum };

// ---------------------------------------------------------------------------
// "Why did my marks change?"
// ---------------------------------------------------------------------------

export interface MarkChange {
  q: number;
  yourAnswer: string | null;
  before: Outcome;
  after: Outcome;
  deltaMarks: number;
  note: string;
}

export function explainKeyChange(answers: (string | null)[], oldKey: KeyItem[], newKey: KeyItem[]): MarkChange[] {
  const changes: MarkChange[] = [];
  const oldByQ = new Map(oldKey.map((k) => [k.q, k]));
  for (const item of newKey) {
    const prev = oldByQ.get(item.q);
    if (!prev) continue;
    const answer = answers[item.q - 1] ?? null;
    const before = outcomeFor(answer, prev);
    const after = outcomeFor(answer, item);
    const deltaMarks = (QUARTERS[after] - QUARTERS[before]) / 4;
    if (deltaMarks === 0) continue;
    let note: string;
    if (item.dropped && !prev.dropped) note = 'Question dropped: full marks to every candidate';
    else if (!item.dropped && prev.dropped) note = 'Question reinstated';
    else note = `Answer key changed from ${prev.correct.join('/')} to ${item.correct.join('/')}`;
    changes.push({ q: item.q, yourAnswer: answer, before, after, deltaMarks, note });
  }
  return changes;
}
