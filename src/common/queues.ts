import { Queue, Worker, UnrecoverableError, type Job, type JobsOptions } from 'bullmq';
import { config } from './config';
import { logger } from './logger';
import { withTrace } from './trace';
import { PermanentError } from './errors';
import { raiseAlert } from './alerts';
import { maybeCrash } from './chaos';

// BullMQ on Redis is the broker for both events (one queue per subscribing
// service) and work queues. Why BullMQ: docs/solution.md, ADR-002.

const connection = { url: config.redisUrl, maxRetriesPerRequest: null };

export const PRIORITY = {
  urgent: 1, // a single candidate is waiting (reissued card, photo change)
  normal: 5,
  bulk: 10, // whole-population runs
} as const;

const defaultJobOptions: JobsOptions = {
  attempts: 8,
  backoff: { type: 'exponential', delay: 1000 },
  removeOnComplete: { age: 24 * 3600, count: 50_000 },
  removeOnFail: { age: 7 * 24 * 3600 },
};

// Payload shape of every job: the trace id rides along with the input.
export interface JobData<T = unknown> {
  traceId?: string;
  input: T;
}

const queues = new Map<string, Queue>();

export function queue(name: string): Queue {
  let q = queues.get(name);
  if (!q) {
    q = new Queue(name, { connection, defaultJobOptions });
    queues.set(name, q);
  }
  return q;
}

export const dlqName = (name: string) => `${name}.dlq`;

export interface WorkerOptions {
  concurrency?: number;
  // e.g. { max: 1, duration: 1000 } = one job per second across all copies.
  limiter?: { max: number; duration: number };
  lockDurationMs?: number;
}

const workers: Worker[] = [];

export function startWorker<T>(
  name: string,
  handler: (input: T, job: Job<JobData<T>>) => Promise<unknown>,
  opts: WorkerOptions = {},
): Worker {
  const worker = new Worker<JobData<T>>(
    name,
    async (job) =>
      withTrace(job.data?.traceId, async () => {
        await maybeCrash(name);
        try {
          return await handler(job.data.input, job);
        } catch (err) {
          if (err instanceof PermanentError) throw new UnrecoverableError(err.message);
          throw err;
        }
      }),
    {
      connection,
      concurrency: opts.concurrency ?? 4,
      limiter: opts.limiter,
      // Locks are renewed while a job runs; a short lock means a killed
      // worker's job is picked up again quickly.
      lockDuration: opts.lockDurationMs ?? 30_000,
      stalledInterval: 10_000,
      // A worker that dies mid-job loses its lock; the job is picked up again
      // after the lock expires. Allow a few of those before giving up.
      maxStalledCount: 3,
    },
  );

  worker.on('failed', async (job, err) => {
    if (!job) return;
    const attempts = job.opts.attempts ?? 1;
    const final = err.name === 'UnrecoverableError' || job.attemptsMade >= attempts;
    withTrace(job.data?.traceId, () =>
      logger.warn({ queue: name, jobId: job.id, attempt: job.attemptsMade, final, err: err.message }, 'job failed'),
    );
    if (!final) return;
    try {
      await queue(dlqName(name)).add(job.name, {
        traceId: job.data?.traceId,
        input: { original: job.data, jobId: job.id, error: err.message, failedAt: new Date().toISOString() },
      });
      await withTrace(job.data?.traceId, () =>
        raiseAlert({
          source: `queue:${name}`,
          severity: 'critical',
          message: `Job ${job.id} moved to dead-letter queue: ${err.message}`,
          ref: String(job.id),
        }),
      );
    } catch (dlqErr) {
      logger.error({ dlqErr }, 'failed to dead-letter job');
    }
  });
  worker.on('error', (err) => logger.error({ err, queue: name }, 'worker error'));

  workers.push(worker);
  logger.info({ queue: name, concurrency: opts.concurrency ?? 4 }, 'worker started');
  return worker;
}

export async function enqueue<T>(name: string, jobName: string, input: T, opts: JobsOptions & { traceId?: string } = {}) {
  const { traceId, ...jobOpts } = opts;
  return queue(name).add(jobName, { traceId, input }, jobOpts);
}

export async function queueStats(names: string[]) {
  const out: Record<string, Record<string, number>> = {};
  for (const n of names) {
    out[n] = await queue(n).getJobCounts('waiting', 'active', 'delayed', 'prioritized', 'failed', 'completed');
    out[dlqName(n)] = await queue(dlqName(n)).getJobCounts('waiting');
  }
  return out;
}

// Put dead-lettered jobs back on their original queue (after a fix).
export async function redriveDlq(name: string) {
  const dlq = queue(dlqName(name));
  const jobs = await dlq.getJobs(['waiting'], 0, 1000);
  for (const j of jobs) {
    const original = (j.data as JobData<{ original: JobData }>).input.original;
    await queue(name).add(j.name, original, { attempts: defaultJobOptions.attempts });
    await j.remove();
  }
  return jobs.length;
}

export async function closeQueues() {
  await Promise.all(workers.map((w) => w.close().catch(() => undefined)));
  await Promise.all([...queues.values()].map((q) => q.close().catch(() => undefined)));
}

export async function obliterateQueues(names: string[]) {
  for (const n of names) {
    for (const q of [queue(n), queue(dlqName(n))]) {
      await q.obliterate({ force: true }).catch((err) => logger.warn({ err, q: q.name }, 'obliterate failed'));
    }
  }
}
