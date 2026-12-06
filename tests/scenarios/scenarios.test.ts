import { beforeAll, describe, expect, it } from 'vitest';
import { api, waitFor } from '../../scenarios/client';
import { makeCtx, type ScaleName } from '../../scenarios/fixtures';
import { checkInvariants } from '../../scenarios/invariants';
import { scenarios } from '../../scenarios/list';

// The 18 scenarios from the brief, against the running stack
// (docker compose up, or scripts/dev-start.sh). Same code as
// `npm run scenario`; this just reports through vitest.

const seed = Number(process.env.SCENARIO_SEED ?? 42);
const scale = (process.env.SCENARIO_SCALE ?? 'tiny') as ScaleName;

beforeAll(async () => {
  await waitFor('platform', async () => (await api.get('/api/query/clock')).now, 120_000, 1000);
}, 130_000);

describe(`scenarios (seed ${seed}, scale ${scale})`, () => {
  for (const s of scenarios) {
    it(`${s.id}. ${s.title}`, async () => {
      await s.run(makeCtx(seed * 1000 + s.id, scale, true));
      const failed = (await checkInvariants()).filter((c) => !c.ok);
      expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
    }, 900_000);
  }
});
