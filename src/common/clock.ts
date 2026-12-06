import { redis } from './redis';
import { logger } from './logger';

// The system clock can be told what time it is. Every service reads the same
// offset from Redis, so tests can jump to the result-publication minute or a
// day ahead without waiting. In production the offset is simply 0.

const KEY = 'ph:clock:offset_ms';
let offsetMs = 0;
let timer: NodeJS.Timeout | undefined;

async function refresh() {
  try {
    const raw = await redis().get(KEY);
    offsetMs = raw ? Number(raw) : 0;
  } catch (err) {
    logger.warn({ err }, 'clock refresh failed, keeping last offset');
  }
}

export const clock = {
  async start() {
    await refresh();
    timer ??= setInterval(refresh, 250).unref();
  },
  stop() {
    if (timer) clearInterval(timer);
    timer = undefined;
  },
  now(): Date {
    return new Date(Date.now() + offsetMs);
  },
  nowMs(): number {
    return Date.now() + offsetMs;
  },
  async set(isoOrMs: string | number) {
    const target = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
    if (Number.isNaN(target)) throw new Error(`Bad time ${isoOrMs}`);
    offsetMs = target - Date.now();
    await redis().set(KEY, String(offsetMs));
  },
  async advance(ms: number) {
    await refresh();
    offsetMs += ms;
    await redis().set(KEY, String(offsetMs));
  },
  async reset() {
    offsetMs = 0;
    await redis().del(KEY);
  },
};
