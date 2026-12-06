import { createHash } from 'node:crypto';

// Checksum of a merit list, part of the published contract: evaluation puts
// it on every result revision, the read model recomputes it from what it
// stored, and a rebuilt list must reproduce it exactly.
export interface ChecksumEntry {
  applicantId: string;
  rank: number;
  quarters: number; // raw marks x 4
  normalised: number;
  selected: boolean;
  departmentCode: string | null;
}

export function meritChecksum(entries: ChecksumEntry[]) {
  const h = createHash('sha256');
  for (const e of [...entries].sort((a, b) => a.rank - b.rank)) {
    h.update(`${e.rank}|${e.applicantId}|${e.quarters}|${e.normalised.toFixed(2)}|${e.selected ? 1 : 0}|${e.departmentCode ?? '-'}\n`);
  }
  return h.digest('hex');
}
