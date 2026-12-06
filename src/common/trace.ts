import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

// One trace id follows a request through HTTP calls, outbox rows, queue jobs
// and event envelopes, so `grep <traceId>` over the logs shows the whole path.

interface TraceContext {
  traceId: string;
}

const storage = new AsyncLocalStorage<TraceContext>();

export function newTraceId(): string {
  return randomUUID().replace(/-/g, '');
}

export function currentTraceId(): string | undefined {
  return storage.getStore()?.traceId;
}

export function withTrace<T>(traceId: string | undefined, fn: () => T): T {
  return storage.run({ traceId: traceId || newTraceId() }, fn);
}
