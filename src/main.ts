import path from 'node:path';
import express, { Router } from 'express';
import type { Server } from 'node:http';
import { config, type ServiceName } from './common/config';
import { clock } from './common/clock';
import { createApp, finishApp } from './common/http';
import { logger } from './common/logger';
import { closeQueues } from './common/queues';
import { closeRedis } from './common/redis';
import { ensureBucket } from './common/s3';
import { opsRouter, prepare, startConsumersAndRelay, type ServiceDefinition } from './common/service';
import { startOutboxRelay } from './common/outbox';

// One image, many processes:
//   SERVICE=exam ROLE=api                 HTTP API + event consumer + outbox relay
//   SERVICE=exam ROLE=worker:admit-cards  one kind of worker (scale with replicas)
//   SERVICE=query ROLE=api API_ONLY=1     read replica: HTTP only, no consumers
//   SERVICE=all  ROLE=all                 everything in one process (small hosts)
//   SERVICE=simulators                    payment gateway, SMS, WhatsApp, hubs, departments

const ALL: ServiceName[] = ['applicant', 'payment', 'exam', 'evaluation', 'query', 'notification'];

const loaders: Record<ServiceName, () => Promise<ServiceDefinition>> = {
  applicant: async () => (await import('./services/applicant/service')).default,
  payment: async () => (await import('./services/payment/service')).default,
  exam: async () => (await import('./services/exam/service')).default,
  evaluation: async () => (await import('./services/evaluation/service')).default,
  query: async () => (await import('./services/query/service')).default,
  notification: async () => (await import('./services/notification/service')).default,
};

async function main() {
  const svc = process.env.SERVICE ?? 'all';
  const role = process.env.ROLE ?? 'api';

  if (svc === 'simulators') {
    await (await import('./simulators/server')).start();
    return;
  }

  await ensureBucket();
  await clock.start();

  const names = svc === 'all' ? ALL : (svc.split(',') as ServiceName[]);
  const defs = await Promise.all(names.map((n) => loaders[n]()));
  for (const def of defs) await prepare(def);

  let server: Server | undefined;
  if (role === 'api' || role === 'all') {
    const app = createApp();
    for (const def of defs) {
      const router = Router();
      def.routes(router);
      router.use('/ops', opsRouter(def));
      app.use(`/api/${def.name}`, router);
      // API_ONLY: a stateless read replica (e.g. query-read). Event handling
      // and background loops stay with one instance so projections apply in order.
      if (process.env.API_ONLY !== '1') {
        startConsumersAndRelay(def);
        def.background?.();
      }
    }
    // Single-process hosting: simulators and the built web app from the same port.
    if (process.env.EMBED_SIMULATORS === '1') {
      app.use('/sim', (await import('./simulators/server')).createSimulatorApp());
    }
    if (process.env.STATIC_DIR) {
      const dir = path.resolve(process.env.STATIC_DIR);
      app.use(express.static(dir, { index: false, maxAge: '1h' }));
      app.get(/^\/(?!api\/|sim\/).*/, (_req, res) => res.sendFile(path.join(dir, 'index.html')));
    }
    finishApp(app);
    server = app.listen(config.port, () => logger.info({ port: config.port, services: names }, 'api listening'));
  }

  if (role.startsWith('worker:') || role === 'all') {
    const kinds = role === 'all' ? null : role.slice('worker:'.length).split(',');
    for (const def of defs) {
      const available = def.workers ?? {};
      const wanted = kinds ?? Object.keys(available);
      for (const kind of wanted) {
        const start = available[kind];
        if (!start) throw new Error(`${def.name} has no worker kind "${kind}" (has: ${Object.keys(available).join(', ')})`);
        start();
      }
      // Workers write to the outbox too; relaying from here means their
      // events still go out while the API process is down.
      if (role !== 'all') startOutboxRelay(def.db, def.outbox, def.name);
    }
  }

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
    server?.close();
    await closeQueues();
    clock.stop();
    await closeRedis();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
