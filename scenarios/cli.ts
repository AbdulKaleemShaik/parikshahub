import { api, waitFor } from './client';
import { makeCtx, SCALES, type ScaleName } from './fixtures';
import { checkInvariants, printChecks } from './invariants';
import { scenarios } from './list';

// npm run scenario -- [--seed 42] [--scale small] [--only 1,2,7] [--quiet]
//
// Runs each scenario against the running stack: resets everything, builds the
// state from the seed, injects the faults, checks the scenario's own
// expectations, then checks every invariant. Same seed, same run.

function arg(name: string, fallback?: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : process.env[`SCENARIO_${name.toUpperCase()}`] ?? fallback;
}

async function main() {
  const seed = Number(arg('seed', '42'));
  const scale = arg('scale', 'small') as ScaleName;
  if (!SCALES[scale]) throw new Error(`Unknown scale ${scale}; one of ${Object.keys(SCALES).join(', ')}`);
  const only = arg('only')?.split(',').map(Number);
  const quiet = process.argv.includes('--quiet');
  const list = scenarios.filter((s) => !only || only.includes(s.id));

  await waitFor('platform to be up', async () => (await api.get('/api/query/clock')).now, 180_000, 1000);
  console.log(`ParikshaHub scenario runner — seed ${seed}, scale ${scale} (${SCALES[scale].applicants} applicants), ${list.length} scenarios\n`);

  const summary: { id: number; title: string; ok: boolean; ms: number; error?: string }[] = [];
  for (const s of list) {
    const ctx = makeCtx(seed * 1000 + s.id, scale, quiet);
    const started = Date.now();
    console.log(`▶ ${String(s.id).padStart(2)}. ${s.title}`);
    let ok = true;
    let error: string | undefined;
    try {
      const outcome = await s.run(ctx);
      console.log(`    outcome: ${JSON.stringify(outcome)}`);
      const checks = await checkInvariants();
      if (!quiet) printChecks(checks);
      const failed = checks.filter((c) => !c.ok);
      if (failed.length) {
        ok = false;
        error = `invariants violated: ${failed.map((f) => f.id).join(', ')}`;
        printChecks(failed);
      }
    } catch (err) {
      ok = false;
      error = (err as Error).message;
    }
    const ms = Date.now() - started;
    console.log(`  ${ok ? 'PASS' : 'FAIL'} in ${(ms / 1000).toFixed(1)}s${error ? `: ${error}` : ''}\n`);
    summary.push({ id: s.id, title: s.title, ok, ms, error });
  }

  console.log('Summary');
  for (const r of summary) console.log(`  ${r.ok ? '✓' : '✗'} ${String(r.id).padStart(2)}. ${r.title} (${(r.ms / 1000).toFixed(0)}s)`);
  const failed = summary.filter((r) => !r.ok).length;
  console.log(`\n${summary.length - failed}/${summary.length} passed (seed ${seed}, scale ${scale})`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
