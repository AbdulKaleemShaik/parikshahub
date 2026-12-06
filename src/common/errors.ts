// Errors that map to HTTP responses. Anything else becomes a 500.
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public code = 'error',
    public details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string, details?: unknown) => new HttpError(400, msg, 'bad_request', details);
export const unauthorized = (msg = 'Login required') => new HttpError(401, msg, 'unauthorized');
export const forbidden = (msg = 'Not allowed') => new HttpError(403, msg, 'forbidden');
export const notFound = (msg = 'Not found') => new HttpError(404, msg, 'not_found');
export const conflict = (msg: string, details?: unknown) => new HttpError(409, msg, 'conflict', details);
export const tooEarly = (msg: string) => new HttpError(425, msg, 'too_early');

// Thrown inside a job when retrying cannot help (bad input, corrupt file).
// The queue helper turns it into a BullMQ UnrecoverableError so the job goes
// straight to the dead-letter queue.
export class PermanentError extends Error {}

// Postgres unique_violation, possibly wrapped by drizzle.
export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } } | undefined;
  return e?.code === '23505' || e?.cause?.code === '23505';
}
