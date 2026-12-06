import { config } from './config';
import { logger } from './logger';
import { redis } from './redis';

// Test-only fault injection: "kill a worker halfway through a job".
// POST /api/query/admin/chaos {queue, crashes, afterMs} sets a counter; the
// next workers on that queue to pick up a job exit hard (no cleanup, as if
// killed) `afterMs` into it. Docker restarts them; the job is picked up again
// once its lock expires. Disabled unless ALLOW_TEST_ENDPOINTS is on.

const key = (queue: string) => `ph:chaos:${queue}`;

export async function armChaos(queue: string, crashes: number, afterMs: number) {
  await redis().set(key(queue), JSON.stringify({ crashes, afterMs }));
}

export async function maybeCrash(queue: string) {
  if (!config.allowTestEndpoints) return;
  const raw = await redis().get(key(queue));
  if (!raw) return;
  const { crashes, afterMs } = JSON.parse(raw) as { crashes: number; afterMs: number };
  if (crashes <= 0) return;
  // Claim one crash atomically-enough (a lost race just means one extra crash).
  const left = crashes - 1;
  if (left > 0) await redis().set(key(queue), JSON.stringify({ crashes: left, afterMs }));
  else await redis().del(key(queue));
  logger.warn({ queue, afterMs }, 'CHAOS: this worker will die mid-job');
  setTimeout(() => process.exit(137), afterMs);
}
