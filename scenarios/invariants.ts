import { api, sim } from './client';

// Check every invariant the system can report on, plus the ones only the
// outside world can see (money that really moved, messages that really
// arrived), which come from the simulators.

export interface Check {
  id: string;
  description: string;
  ok: boolean;
  detail?: unknown;
}

const SERVICES = ['payment', 'exam', 'evaluation', 'query', 'notification'];

export async function checkInvariants(): Promise<Check[]> {
  const checks: Check[] = [];
  for (const s of SERVICES) {
    const res = await api.get(`/api/${s}/ops/invariants`);
    checks.push(...res.results);
  }
  const ledger = await sim.get('/gateway/ledger');
  checks.push({
    id: 'I1.gateway_ledger',
    description: 'At the gateway, nobody is net-charged the exam fee more than once',
    ok: ledger.overchargedExamFee.length === 0,
    detail: ledger.overchargedExamFee,
  });
  for (const ch of ['sms', 'whatsapp']) {
    const st = await sim.get(`/${ch}/stats`);
    checks.push({
      id: `I9.${ch}_vendor_duplicates`,
      description: `No phone received the same ${ch} message twice`,
      ok: st.duplicates === 0,
      detail: st,
    });
  }
  return checks;
}

export function assertAll(checks: Check[]) {
  const failed = checks.filter((c) => !c.ok);
  if (failed.length) {
    throw new Error(`Invariants violated:\n${failed.map((f) => `  ✗ ${f.id}: ${f.description} ${JSON.stringify(f.detail).slice(0, 300)}`).join('\n')}`);
  }
}

export function printChecks(checks: Check[]) {
  for (const c of checks) console.log(`    ${c.ok ? '✓' : '✗'} ${c.id.padEnd(28)} ${c.description}`);
}
