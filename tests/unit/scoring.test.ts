import { describe, expect, it } from 'vitest';
import {
  buildMerit,
  compareMerit,
  computeParams,
  explainKeyChange,
  normalise,
  outcomeFor,
  postSlots,
  round2,
  scoreSheet,
  type KeyItem,
  type MeritInput,
} from '../../src/services/evaluation/scoring';
import { meritChecksum } from '../../src/common/checksum';

const key = (answers: string[], dropped: number[] = []): KeyItem[] =>
  answers.map((a, i) => ({ q: i + 1, correct: dropped.includes(i + 1) ? [] : [a], dropped: dropped.includes(i + 1) }));

describe('marking', () => {
  it('gives +4 for correct, -1 for wrong, 0 for blank', () => {
    const s = scoreSheet(['A', 'B', null], key(['A', 'C', 'D']));
    expect(s).toMatchObject({ quarters: 4 - 1 + 0, correct: 1, wrong: 1, blank: 1, outcomes: 'CWB' });
  });

  it('counts more than one filled bubble as wrong, even if one of them is right', () => {
    expect(outcomeFor('AB', { q: 1, correct: ['A'], dropped: false })).toBe('W');
  });

  it('accepts any of several correct options', () => {
    expect(outcomeFor('B', { q: 1, correct: ['A', 'B'], dropped: false })).toBe('C');
  });

  it('gives everyone +4 for a dropped question, whatever they marked', () => {
    const k = key(['A', 'B'], [2]);
    for (const ans of ['A', 'B', 'C', null, 'AB']) {
      expect(scoreSheet(['A', ans], k).quarters).toBe(8);
    }
  });
});

describe('normalisation', () => {
  it('uses the population standard deviation', () => {
    // raw marks 2, 4, 6 -> mean 4, population sd sqrt(8/3)
    const p = computeParams(new Map([[1, [8, 16, 24]]]));
    expect(p.shifts['1'].mean).toBe(4);
    expect(p.shifts['1'].sd).toBeCloseTo(Math.sqrt(8 / 3), 12);
  });

  it('maps each shift onto the overall mean and spread', () => {
    const p = computeParams(
      new Map([
        [1, [40, 80, 120]], // raw 10, 20, 30: an easy shift
        [2, [0, 40, 80]], // raw 0, 10, 20: a hard one
      ]),
    );
    const top1 = normalise(120, p.shifts['1'], p.overall);
    const top2 = normalise(80, p.shifts['2'], p.overall);
    expect(top1).toBe(top2); // best of each shift ends up equal
  });

  it('gives a shift where everyone scored the same the overall mean', () => {
    const p = computeParams(new Map([[1, [40, 40]], [2, [0, 80]]]));
    expect(normalise(40, p.shifts['1'], p.overall)).toBe(round2(p.overall.mean));
  });

  it('rounds half away from zero', () => {
    expect(round2(1.005)).toBe(1.01);
    expect(round2(-1.005)).toBe(-1.01);
    expect(round2(2.675)).toBe(2.68);
    expect(round2(0.004)).toBe(0);
  });

  it('does not depend on the order scores arrive in', () => {
    const a = computeParams(new Map([[1, [4, 8, 15, 16, 23, 42]]]));
    const b = computeParams(new Map([[1, [42, 23, 16, 15, 8, 4]]]));
    expect(a).toEqual(b);
  });
});

describe('merit', () => {
  const base = (over: Partial<MeritInput>): MeritInput => ({
    applicantId: 'x',
    regNo: 'SSRB260000001',
    shift: 1,
    sheetId: 's',
    keyId: 1,
    quarters: 0,
    wrong: 0,
    dob: '1995-01-01',
    normalised: 50,
    ...over,
  });

  it('breaks ties on fewer wrong answers, then the older candidate, then registration number', () => {
    const a = base({ regNo: 'A', wrong: 3 });
    const b = base({ regNo: 'B', wrong: 1 });
    expect(compareMerit(a, b)).toBeGreaterThan(0);
    const older = base({ regNo: 'Z', dob: '1990-05-05' });
    const younger = base({ regNo: 'A', dob: '1999-05-05' });
    expect(compareMerit(older, younger)).toBeLessThan(0);
    expect(compareMerit(base({ regNo: 'A' }), base({ regNo: 'B' }))).toBeLessThan(0);
  });

  it('fills posts round-robin across departments in merit order', () => {
    const slots = postSlots([
      { code: 'D02', name: 'B', posts: 1 },
      { code: 'D01', name: 'A', posts: 2 },
    ]);
    expect(slots).toEqual(['D01', 'D02', 'D01']);
  });

  it('selects exactly as many candidates as there are posts', () => {
    const inputs = Array.from({ length: 10 }, (_, i) => base({ applicantId: `a${i}`, regNo: `R${i}`, normalised: i }));
    const merit = buildMerit(inputs, [{ code: 'D01', name: 'A', posts: 4 }]);
    expect(merit.filter((m) => m.selected)).toHaveLength(4);
    expect(merit[0]).toMatchObject({ rank: 1, regNo: 'R9', selected: true, departmentCode: 'D01' });
    expect(merit[4]).toMatchObject({ rank: 5, selected: false, departmentCode: null });
  });

  it('checksum ignores row order but not content', () => {
    const rows = [
      { applicantId: 'a', rank: 1, quarters: 400, normalised: 99.5, selected: true, departmentCode: 'D01' },
      { applicantId: 'b', rank: 2, quarters: 300, normalised: 80, selected: false, departmentCode: null },
    ];
    expect(meritChecksum(rows)).toBe(meritChecksum([...rows].reverse()));
    expect(meritChecksum(rows)).not.toBe(meritChecksum([{ ...rows[0], normalised: 99.49 }, rows[1]]));
  });
});

describe('explaining a key change', () => {
  it('lists only the questions whose outcome changed for this candidate, with the mark difference', () => {
    const before = key(['A', 'B', 'C', 'D']);
    const after = [
      { q: 1, correct: ['A'], dropped: false }, // unchanged
      { q: 2, correct: ['C'], dropped: false }, // key changed B -> C
      { q: 3, correct: [], dropped: true }, // dropped
      { q: 4, correct: ['D'], dropped: false },
    ];
    const changes = explainKeyChange(['A', 'C', 'C', 'D'], before, after);
    expect(changes.map((c) => c.q)).toEqual([2]); // q3: was correct, now dropped: still +4
    expect(changes[0]).toMatchObject({ before: 'W', after: 'C', deltaMarks: 1.25 });

    const blankOnQ3 = explainKeyChange(['A', 'B', null, 'D'], before, after);
    expect(blankOnQ3).toEqual([expect.objectContaining({ q: 2, deltaMarks: -1.25 }), expect.objectContaining({ q: 3, deltaMarks: 1, note: expect.stringContaining('dropped') })]);
  });
});
