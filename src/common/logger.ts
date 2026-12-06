import pino from 'pino';
import { config } from './config';
import { currentTraceId } from './trace';

export const logger = pino({
  level: config.logLevel,
  base: { svc: process.env.SERVICE_NAME ?? 'unknown', role: process.env.ROLE ?? 'api' },
  mixin() {
    const traceId = currentTraceId();
    return traceId ? { traceId } : {};
  },
  timestamp: pino.stdTimeFunctions.isoTime,
});

export type Logger = typeof logger;
