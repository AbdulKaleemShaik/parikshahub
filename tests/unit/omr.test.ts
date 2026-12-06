import { describe, expect, it } from 'vitest';
import { CorruptSheetError, drawSheet, readSheet } from '../../src/common/omrSheet';

const answers = Array.from({ length: 150 }, (_, i) => (i % 7 === 0 ? null : 'ABCD'[i % 4]));

describe('answer sheet reader', () => {
  it('reads back exactly what was marked', () => {
    answers[5] = 'AC'; // two bubbles
    const r = readSheet(drawSheet({ sheetId: 'S1', regNo: 'SSRB260000001', shift: 2, answers }));
    expect(r.status).toBe('ok');
    if (r.status === 'ok') {
      expect(r.answers).toEqual(answers);
      expect(r.regNo).toBe('SSRB260000001');
      expect(r.shift).toBe(2);
    }
  });

  it('sends a faint mark to a person instead of guessing', () => {
    const r = readSheet(drawSheet({ sheetId: 'S2', regNo: 'SSRB260000002', shift: 1, answers, faint: [12] }));
    expect(r.status).toBe('needs_review');
  });

  it('sends an unreadable registration number to a person', () => {
    const r = readSheet(drawSheet({ sheetId: 'S3', regNo: 'SSRB260000003', shift: 1, answers, regConfidence: 0.4 }));
    // The reader's guess is kept for the reviewer to confirm, not trusted.
    expect(r).toMatchObject({ status: 'needs_review', reason: expect.stringMatching(/registration/i) });
  });

  it('rejects a truncated image as corrupt', () => {
    const svg = drawSheet({ sheetId: 'S4', regNo: 'SSRB260000004', shift: 1, answers });
    expect(() => readSheet(svg.slice(0, svg.length / 2))).toThrow(CorruptSheetError);
    expect(() => readSheet(Buffer.from([0xff, 0xd8, 0x00]))).toThrow(CorruptSheetError);
  });
});
