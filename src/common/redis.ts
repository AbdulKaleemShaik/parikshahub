import { Redis } from 'ioredis';
import { config } from './config';

let shared: Redis | undefined;

// Plain commands (cache, clock offset, alerts). BullMQ creates its own
// connections from the URL.
export function redis(): Redis {
  if (!shared) {
    shared = new Redis(config.redisUrl, { maxRetriesPerRequest: 3, lazyConnect: false });
  }
  return shared;
}

export async function closeRedis() {
  if (shared) {
    await shared.quit().catch(() => undefined);
    shared = undefined;
  }
}
