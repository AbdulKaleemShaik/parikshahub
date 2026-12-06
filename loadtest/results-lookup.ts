import autocannon from 'autocannon';
import fs from 'node:fs';
import path from 'node:path';
import { api, as, PH_URL } from '../scenarios/client';
import { cycleToExamTaken, finalKeysAndPublish, makeCtx, resetAll, setClock, waitForSheetsRead, type ScaleName } from '../scenarios/fixtures';

// Result-day load test, scaled down: many people looking up their result
// at once, right after the publication minute.
//
//   npm run loadtest -- [--setup] [--scale small] [--connections 200] [--seconds 30]
//
// --setup builds a fresh published result first (resets all data!).
// Lookups mix: 90% real (regNo, dob) pairs, 10% wrong date of birth (404).

const arg = (n: string, d: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : d;
};

async function ensurePublished(setup: boolean, scale: ScaleName) {
  const status = await api.get('/api/query/results-status');
  if (status.published.length && !setup) return;
  if (!setup) throw new Error('No published result. Run with --setup to build one (this resets all data).');
  console.log(`Building a published result at scale "${scale}" ...`);
  const ctx = makeCtx(4242, scale, false);
  await resetAll();
  const { keys, plans } = await cycleToExamTaken(ctx);
  await waitForSheetsRead(plans.length, 1_800_000);
  const { publishAt } = await finalKeysAndPublish(ctx, keys);
  await setClock(publishAt);
  await new Promise((r) => setTimeout(r, 1000));
}

async function samplePairs(n: number) {
  const admin = await as('admin');
  const helpdesk = await as('helpdesk');
  const merit = await api.get(`/api/query/merit?limit=${n}`, admin);
  const pairs: { regNo: string; dob: string }[] = [];
  for (const row of merit.rows) {
    const c = await api.get(`/api/query/helpdesk/candidates/${row.regNo}`, helpdesk);
    pairs.push({ regNo: row.regNo, dob: c.dob });
  }
  return pairs;
}

async function main() {
  const scale = arg('scale', 'small') as ScaleName;
  const connections = Number(arg('connections', '200'));
  const seconds = Number(arg('seconds', '30'));
  await ensurePublished(process.argv.includes('--setup'), scale);
  const pairs = await samplePairs(Number(arg('candidates', '1000')));
  console.log(`Hitting GET /api/query/results/:regNo?dob= for ${pairs.length} candidates, ${connections} connections, ${seconds}s`);

  let i = 0;
  const result = await autocannon({
    // LOADTEST_TARGET: hit the read replicas directly instead of the gateway
    // (the gateway rate-limits result lookups per IP; see docs/operations.md).
    url: process.env.LOADTEST_TARGET ?? PH_URL,
    connections,
    duration: seconds,
    requests: [
      {
        method: 'GET',
        setupRequest: (req) => {
          const p = pairs[i++ % pairs.length];
          const dob = i % 10 === 0 ? '1900-01-01' : p.dob;
          return { ...req, path: `/api/query/results/${p.regNo}?dob=${dob}` };
        },
      },
    ],
  });

  const summary = {
    at: new Date().toISOString(),
    target: process.env.LOADTEST_TARGET ?? PH_URL,
    connections,
    seconds,
    candidates: pairs.length,
    requests: result.requests.total,
    perSecond: { average: result.requests.average, max: result.requests.max },
    latencyMs: { p50: result.latency.p50, p90: result.latency.p90, p99: result.latency.p99, max: result.latency.max },
    status: { '2xx': result['2xx'], '4xx': result['4xx'], '5xx': result['5xx'] },
    errors: result.errors,
    timeouts: result.timeouts,
  };
  console.log(JSON.stringify(summary, null, 2));
  const out = path.join(import.meta.dirname, 'results');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'latest.json'), JSON.stringify(summary, null, 2));
  // Expected 404s are the wrong-dob 10%; anything 5xx or a transport error fails the run.
  process.exit(result['5xx'] || result.errors ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
