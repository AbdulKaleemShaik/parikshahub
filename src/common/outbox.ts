import { randomUUID } from 'node:crypto';
import { asc, inArray, isNull } from 'drizzle-orm';
import type { JobsOptions } from 'bullmq';
import type { ServiceName } from './config';
import { config } from './config';
import type { Db, DbOrTx, OutboxTable } from './db';
import {
  buildEventData,
  eventQueueName,
  subscribersOf,
  type EventData,
  type EventEnvelope,
  type EventType,
} from './events';
import { logger } from './logger';
import { queue } from './queues';
import { currentTraceId } from './trace';

export interface JobRequest {
  jobId?: string;
  priority?: number;
  delay?: number;
  attempts?: number;
}

// Write events and jobs into the outbox inside the caller's transaction.
export function makeOutbox(outbox: OutboxTable) {
  return {
    // asVersion: emit an older shape, as an old, not-yet-upgraded producer would.
    async event<T extends EventType>(tx: DbOrTx, type: T, data: EventData<T>, asVersion?: number): Promise<string> {
      const id = randomUUID();
      const built = buildEventData(type, data, asVersion);
      await tx.insert(outbox).values({
        id,
        kind: 'event',
        type,
        version: built.version,
        payload: built.data as object,
        compat: built.compat ?? null,
        traceId: currentTraceId() ?? null,
      });
      return id;
    },

    async job(tx: DbOrTx, queueName: string, jobName: string, input: unknown, opts: JobRequest = {}) {
      const id = randomUUID();
      await tx.insert(outbox).values({
        id,
        kind: 'job',
        type: queueName,
        payload: { name: jobName, input } as object,
        jobOptions: opts as object,
        traceId: currentTraceId() ?? null,
      });
      return id;
    },

    // Many jobs at once (bulk runs enqueue thousands of chunks).
    async jobs(tx: DbOrTx, queueName: string, items: { jobName: string; input: unknown; opts?: JobRequest }[]) {
      const traceId = currentTraceId() ?? null;
      for (let i = 0; i < items.length; i += 1000) {
        await tx.insert(outbox).values(
          items.slice(i, i + 1000).map((it) => ({
            id: randomUUID(),
            kind: 'job',
            type: queueName,
            payload: { name: it.jobName, input: it.input } as object,
            jobOptions: (it.opts ?? {}) as object,
            traceId,
          })),
        );
      }
    },
  };
}

export type Outbox = ReturnType<typeof makeOutbox>;

// Copy unpublished outbox rows to Redis. Several relays can run at once:
// SKIP LOCKED gives each a different slice. If we crash after adding to
// Redis but before marking rows published, the rows go out again; the fixed
// job id makes BullMQ ignore the repeat, and consumers dedupe on event id
// anyway.
export async function relayBatch(db: Db, outbox: OutboxTable, service: ServiceName, limit = 500): Promise<number> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(outbox)
      .where(isNull(outbox.publishedAt))
      .orderBy(asc(outbox.seq))
      .limit(limit)
      .for('update', { skipLocked: true });
    if (rows.length === 0) return 0;

    const byQueue = new Map<string, { name: string; data: unknown; opts: JobsOptions }[]>();
    const push = (q: string, item: { name: string; data: unknown; opts: JobsOptions }) => {
      const list = byQueue.get(q) ?? [];
      list.push(item);
      byQueue.set(q, list);
    };

    for (const r of rows) {
      const traceId = r.traceId ?? undefined;
      if (r.kind === 'event') {
        const env: EventEnvelope = {
          id: r.id,
          type: r.type,
          version: r.version,
          occurredAt: r.createdAt.toISOString(),
          producer: service,
          traceId,
          data: r.payload,
          compat: (r.compat as Record<string, unknown> | null) ?? undefined,
        };
        for (const sub of subscribersOf(r.type)) {
          push(eventQueueName(sub), { name: r.type, data: { traceId, input: env }, opts: { jobId: r.id } });
        }
      } else {
        const payload = r.payload as { name: string; input: unknown };
        const opts = (r.jobOptions ?? {}) as JobRequest;
        push(r.type, {
          name: payload.name,
          data: { traceId, input: payload.input },
          opts: { ...opts, jobId: opts.jobId ?? r.id },
        });
      }
    }

    for (const [q, items] of byQueue) {
      await queue(q).addBulk(items);
    }
    await tx
      .update(outbox)
      .set({ publishedAt: new Date() })
      .where(inArray(outbox.seq, rows.map((r) => r.seq)));
    return rows.length;
  });
}

export function startOutboxRelay(db: Db, outbox: OutboxTable, service: ServiceName) {
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      let sent = 0;
      try {
        sent = await relayBatch(db, outbox, service);
      } catch (err) {
        logger.error({ err }, 'outbox relay batch failed, will retry');
        await sleep(1000);
      }
      if (sent === 0) await sleep(config.outboxPollMs);
    }
  };
  void loop();
  logger.info('outbox relay started');
  return () => {
    stopped = true;
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
