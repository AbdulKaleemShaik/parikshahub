import type { ServiceName } from './config';
import type { Db, InboxTable, Tx } from './db';
import { eventQueueName, readEvent, type EventEnvelope, type EventType } from './events';
import { logger } from './logger';
import { startWorker } from './queues';

export interface EventHandler<D = any> {
  // The shape this handler is written against; older/newer shapes are
  // converted (see readEvent).
  version: number;
  knownVersions?: number[];
  handle: (tx: Tx, data: D, env: EventEnvelope) => Promise<void>;
}

export type HandlerMap = Partial<Record<EventType, EventHandler>>;

// Apply an event exactly once: the inbox insert and the handler's writes
// commit together, so a redelivered event finds its id already there and is
// skipped. Handlers must also cope with events arriving out of order; each
// one says how.
export async function applyEvent(db: Db, inbox: InboxTable, handlers: HandlerMap, env: EventEnvelope) {
  const handler = handlers[env.type as EventType];
  if (!handler) return 'ignored';
  const data = readEvent(env, handler.version, handler.knownVersions);
  return db.transaction(async (tx) => {
    const fresh = await tx
      .insert(inbox)
      .values({ eventId: env.id, type: env.type })
      .onConflictDoNothing()
      .returning({ id: inbox.eventId });
    if (fresh.length === 0) {
      logger.debug({ eventId: env.id, type: env.type }, 'duplicate event skipped');
      return 'duplicate';
    }
    await handler.handle(tx, data, env);
    return 'applied';
  });
}

export function startEventConsumer(
  service: ServiceName,
  db: Db,
  inbox: InboxTable,
  handlers: HandlerMap,
  concurrency = 8,
) {
  return startWorker<EventEnvelope>(
    eventQueueName(service),
    (env) => applyEvent(db, inbox, handlers, env),
    { concurrency },
  );
}
