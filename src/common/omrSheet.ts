import { OPTIONS, QUESTIONS_PER_PAPER } from './reference';

// The answer-sheet image format shared by the scanning hubs and the
// platform's OMR reader. Real hubs send scans; ours are SVG drawings of the
// sheet in which each bubble's darkness is its fill-opacity. That keeps the
// reader honest (it really reads marks off the image, including faint ones
// it is unsure about) while staying small and human-viewable in the review
// queue.

export const FILLED = 0.6; // at or above: a mark
export const FAINT = 0.25; // between FAINT and FILLED: unsure, needs a person

export interface SheetDrawing {
  sheetId: string;
  regNo: string;
  shift: number;
  // One entry per question: null (blank) or one or more option letters.
  answers: (string | null)[];
  // Questions drawn with a half-dark mark the reader cannot decide on.
  faint?: number[];
  // Below 0.9 the registration number box is treated as unreadable.
  regConfidence?: number;
}

export function drawSheet(d: SheetDrawing): string {
  const faint = new Set(d.faint ?? []);
  const cols = 3;
  const perCol = Math.ceil(QUESTIONS_PER_PAPER / cols);
  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="${120 + perCol * 22}" ` +
      `data-sheet="${d.sheetId}" data-reg="${d.regNo}" data-shift="${d.shift}" data-reg-confidence="${d.regConfidence ?? 0.99}">`,
    `<rect width="100%" height="100%" fill="#fff"/>`,
    `<text x="20" y="30" font-size="16" font-family="monospace">SSRB 2026  Sheet ${d.sheetId}</text>`,
    `<text x="20" y="55" font-size="16" font-family="monospace">Reg No: ${d.regNo}   Shift: ${d.shift}</text>`,
  );
  for (let q = 1; q <= QUESTIONS_PER_PAPER; q++) {
    const col = Math.floor((q - 1) / perCol);
    const row = (q - 1) % perCol;
    const x0 = 20 + col * 290;
    const y = 100 + row * 22;
    parts.push(`<text x="${x0}" y="${y + 5}" font-size="12" font-family="monospace">${String(q).padStart(3, ' ')}</text>`);
    const marked = d.answers[q - 1] ?? '';
    OPTIONS.forEach((opt, i) => {
      let opacity = 0.05;
      if (marked.includes(opt)) opacity = faint.has(q) ? 0.4 : 0.92;
      parts.push(
        `<circle cx="${x0 + 50 + i * 40}" cy="${y}" r="8" stroke="#333" fill="#000" fill-opacity="${opacity}" data-q="${q}" data-o="${opt}"/>`,
      );
    });
  }
  parts.push('</svg>');
  return parts.join('\n');
}

export class CorruptSheetError extends Error {}

export type ReadResult =
  | { status: 'ok'; sheetId: string; regNo: string; shift: number; answers: (string | null)[] }
  | { status: 'needs_review'; reason: string; sheetId: string; regNo: string | null; shift: number | null; answers: (string | null)[] };

const attr = (svg: string, name: string) => svg.match(new RegExp(`${name}="([^"]*)"`))?.[1];

// Read marks off a sheet image. Throws CorruptSheetError when the image is
// not a sheet at all (truncated, garbage); returns needs_review when it is a
// sheet but a machine should not decide.
export function readSheet(image: Buffer | string): ReadResult {
  const svg = typeof image === 'string' ? image : image.toString('utf8');
  if (!svg.startsWith('<svg') || !svg.trimEnd().endsWith('</svg>')) {
    throw new CorruptSheetError('not a complete sheet image');
  }
  const sheetId = attr(svg, 'data-sheet');
  const regRaw = attr(svg, 'data-reg');
  const shiftRaw = Number(attr(svg, 'data-shift'));
  const regConfidence = Number(attr(svg, 'data-reg-confidence') ?? '1');
  if (!sheetId) throw new CorruptSheetError('sheet barcode missing');

  const marks = new Map<number, { opt: string; opacity: number }[]>();
  const re = /<circle[^>]*fill-opacity="([\d.]+)"[^>]*data-q="(\d+)"[^>]*data-o="([A-D])"/g;
  let count = 0;
  for (const m of svg.matchAll(re)) {
    count++;
    const q = Number(m[2]);
    const list = marks.get(q) ?? [];
    list.push({ opt: m[3], opacity: Number(m[1]) });
    marks.set(q, list);
  }
  if (count !== QUESTIONS_PER_PAPER * OPTIONS.length) {
    throw new CorruptSheetError(`expected ${QUESTIONS_PER_PAPER * OPTIONS.length} bubbles, found ${count}`);
  }

  const answers: (string | null)[] = [];
  const unsure: number[] = [];
  for (let q = 1; q <= QUESTIONS_PER_PAPER; q++) {
    const bubbles = marks.get(q) ?? [];
    const filled = bubbles.filter((b) => b.opacity >= FILLED).map((b) => b.opt);
    if (bubbles.some((b) => b.opacity >= FAINT && b.opacity < FILLED)) unsure.push(q);
    answers.push(filled.length === 0 ? null : filled.sort().join(''));
  }

  const regNo = regConfidence >= 0.9 && regRaw ? regRaw : null;
  const shift = Number.isInteger(shiftRaw) && shiftRaw >= 1 && shiftRaw <= 3 ? shiftRaw : null;
  if (!regNo) return { status: 'needs_review', reason: 'registration number unreadable', sheetId, regNo: regRaw ?? null, shift, answers };
  if (!shift) return { status: 'needs_review', reason: 'shift box unreadable', sheetId, regNo, shift, answers };
  if (unsure.length) {
    return { status: 'needs_review', reason: `faint marks on questions ${unsure.slice(0, 10).join(', ')}`, sheetId, regNo, shift, answers };
  }
  return { status: 'ok', sheetId, regNo, shift, answers };
}
