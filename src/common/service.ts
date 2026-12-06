import { Router } from 'express';
import type { ServiceName } from './config';
import { config } from './config';
import type { Db, InboxTable, OutboxTable } from './db';
import { runMigrations, truncateSchema } from './db';
import type { HandlerMap } from './consumer';
import { startEventConsumer } from './consumer';
import { startOutboxRelay } from './outbox';
import { obliterateQueues, queueStats, redriveDlq } from './queues';
import { requireRole } from './auth';
import { eventQueueName } from './events';
import { forbidden } from './errors';
import { logger } from './logger';

export interface InvariantResult {
  id: string;
  description: string;
  ok: boolean;
  detail?: unknown;
}

// Everything the bootstrap needs to know about one service.
export interface ServiceDefinition {
  name: ServiceName;
  db: Db;
  migrationsFolder: string;
  outbox: OutboxTable;
  inbox: InboxTable;
  handlers: HandlerMap;
  // Work queues this service owns (for stats, DLQ and test resets).
  queues: string[];
  routes: (router: Router) => void;
  // Worker kinds that can be started as separate processes.
  workers?: Record<string, () => void>;
  // Periodic loops that should run once per service (schedulers, sweepers).
  background?: () => void;
  invariants?: () => Promise<InvariantResult[]>;
  onReset?: () => Promise<void>;
}

export async function prepare(def: ServiceDefinition) {
  await runMigrations(def.db, def.name, def.migrationsFolder);
}

// /api/<svc>/ops/* - operational endpoints every service exposes.
export function opsRouter(def: ServiceDefinition) {
  const r = Router();
  const allQueues = [eventQueueName(def.name), ...def.queues];

  r.get('/queues', requireRole('admin'), async (_req, res) => {
    res.json(await queueStats(allQueues));
  });
  r.post('/dlq/:queue/redrive', requireRole('admin'), async (req, res) => {
    const name = String(req.params.queue);
    if (!allQueues.includes(name)) throw forbidden('Not a queue of this service');
    res.json({ redriven: await redriveDlq(name) });
  });
  // Anyone may read invariant results: they hold counts, never personal data.
  r.get('/invariants', async (_req, res) => {
    const results = (await def.invariants?.()) ?? [];
    res.json({ service: def.name, ok: results.every((x) => x.ok), results });
  });
  r.post('/reset', requireRole('admin'), async (_req, res) => {
    if (!config.allowTestEndpoints) throw forbidden('Test endpoints are disabled');
    await obliterateQueues(allQueues);
    await truncateSchema(def.db, def.name);
    await def.onReset?.();
    logger.warn('service data reset (test endpoint)');
    res.json({ ok: true });
  });
  return r;
}

export function startConsumersAndRelay(def: ServiceDefinition) {
  startOutboxRelay(def.db, def.outbox, def.name);
  startEventConsumer(def.name, def.db, def.inbox, def.handlers);
}
