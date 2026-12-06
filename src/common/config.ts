// All runtime settings come from the environment so the same image can run
// any service or worker. Defaults are for running against `docker compose`
// from the host machine.

function str(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing required env var ${name}`);
  return v;
}

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (Number.isNaN(n)) throw new Error(`Env var ${name} must be a number, got "${raw}"`);
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === '1' || raw.toLowerCase() === 'true';
}

export const config = {
  env: str('NODE_ENV', 'development'),
  port: num('PORT', 3000),
  databaseUrl: str('DATABASE_URL', 'postgres://ph:ph@localhost:5432/parikshahub'),
  redisUrl: str('REDIS_URL', 'redis://localhost:6379'),
  s3: {
    endpoint: str('S3_ENDPOINT', 'http://localhost:8333'),
    region: str('S3_REGION', 'us-east-1'),
    accessKey: str('S3_ACCESS_KEY', 'phaccess'),
    secretKey: str('S3_SECRET_KEY', 'phsecret-local-only'),
    bucket: str('S3_BUCKET', 'parikshahub'),
  },
  jwtSecret: str('JWT_SECRET', 'dev-only-secret-change-me'),
  publicUrl: str('PUBLIC_URL', 'http://localhost:8080'),
  simulatorUrl: str('SIMULATOR_URL', 'http://localhost:4000'),
  // Where simulators send callbacks back to the platform.
  platformUrl: str('PLATFORM_URL', 'http://localhost:8080'),
  gatewaySecret: str('GATEWAY_WEBHOOK_SECRET', 'gw-dev-secret'),
  departmentSigningSecret: str('DEPARTMENT_SIGNING_SECRET', 'dept-dev-secret'),
  // Test-only endpoints (reset, synthetic fixtures). Never on in a real deployment.
  allowTestEndpoints: bool('ALLOW_TEST_ENDPOINTS', true),
  // Bulk synthetic applicants for demo data. Separate so the one-container demo can
  // seed itself while reset, clock and fault injection stay off.
  allowFixtures: bool('ALLOW_FIXTURES', bool('ALLOW_TEST_ENDPOINTS', true)),
  outboxPollMs: num('OUTBOX_POLL_MS', 200),
  logLevel: str('LOG_LEVEL', 'info'),
  // Notification tuning (see docs/operations.md for the numbers behind these).
  sms: {
    ratePerSecond: num('SMS_RATE_PER_SECOND', 100),
    receiptTimeoutSec: num('SMS_RECEIPT_TIMEOUT_SEC', 600),
  },
  whatsapp: {
    receiptTimeoutSec: num('WHATSAPP_RECEIPT_TIMEOUT_SEC', 3600),
  },
  resultNotifyWindowSec: num('RESULT_NOTIFY_WINDOW_SEC', 1800),
};

export type ServiceName =
  | 'applicant'
  | 'payment'
  | 'exam'
  | 'evaluation'
  | 'query'
  | 'notification';
