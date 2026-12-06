import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { ZodError } from 'zod';
import { HttpError } from './errors';
import { logger } from './logger';
import { newTraceId, withTrace } from './trace';
import { parseAuth } from './auth';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  // Trace id: taken from the caller if it sent one, otherwise new. Echoed
  // back so a user-reported problem can be found in the logs.
  app.use((req, res, next) => {
    const incoming = req.header('x-trace-id');
    const traceId = incoming && /^[a-zA-Z0-9-]{8,64}$/.test(incoming) ? incoming : newTraceId();
    res.setHeader('x-trace-id', traceId);
    withTrace(traceId, () => {
      const started = Date.now();
      res.on('finish', () => {
        const ms = Date.now() - started;
        const level = res.statusCode >= 500 ? 'error' : ms > 1000 ? 'warn' : 'debug';
        logger[level]({ method: req.method, path: req.originalUrl, status: res.statusCode, ms }, 'http');
      });
      next();
    });
  });
  // Keep the raw body too: webhook signatures are computed over exact bytes.
  app.use(
    express.json({
      limit: '5mb',
      verify: (req, _res, buf) => {
        (req as Request).rawBody = buf.toString('utf8');
      },
    }),
  );
  app.use(parseAuth);
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}

export function finishApp(app: express.Express) {
  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found', message: 'No such route' });
  });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      res.status(400).json({ error: 'bad_request', message: 'Invalid input', details: err.issues });
      return;
    }
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.code, message: err.message, details: err.details });
      return;
    }
    if (err && typeof err === 'object' && 'type' in err && (err as any).type === 'entity.parse.failed') {
      res.status(400).json({ error: 'bad_request', message: 'Malformed JSON' });
      return;
    }
    logger.error({ err }, 'unhandled error');
    res.status(500).json({ error: 'internal', message: 'Something went wrong' });
  });
  return app;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      rawBody?: string;
    }
  }
}

export type { Router };
