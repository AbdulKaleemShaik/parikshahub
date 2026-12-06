import { redis } from './redis';
import { logger } from './logger';
import { currentTraceId } from './trace';

// "Someone is told": alerts go to a capped Redis stream that the ops
// dashboard reads, and to the error log (where a log-based alert rule would
// page someone in a real deployment).

const STREAM = 'ph:alerts';

export interface Alert {
  source: string;
  severity: 'warning' | 'critical';
  message: string;
  ref?: string;
}

export async function raiseAlert(alert: Alert) {
  logger.error({ alert }, `ALERT ${alert.source}: ${alert.message}`);
  try {
    await redis().xadd(
      STREAM, 'MAXLEN', '~', '5000', '*',
      'source', alert.source,
      'severity', alert.severity,
      'message', alert.message,
      'ref', alert.ref ?? '',
      'traceId', currentTraceId() ?? '',
      'at', new Date().toISOString(),
    );
  } catch (err) {
    logger.error({ err }, 'could not record alert in redis');
  }
}

export async function recentAlerts(limit = 100) {
  const rows = await redis().xrevrange(STREAM, '+', '-', 'COUNT', limit);
  return rows.map(([id, fields]) => {
    const obj: Record<string, string> = { id };
    for (let i = 0; i < fields.length; i += 2) obj[fields[i]] = fields[i + 1];
    return obj;
  });
}

export async function clearAlerts() {
  await redis().del(STREAM);
}
