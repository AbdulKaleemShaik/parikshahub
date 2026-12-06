import { createHmac, timingSafeEqual } from 'node:crypto';

// HMAC-SHA256 over "<timestamp>.<body>", sent as
//   X-Signature: t=<unix seconds>,v1=<hex>
// Used for gateway callbacks to us and for our notifications to departments.

export function sign(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)) {
  const mac = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

export function verify(secret: string, body: string, header: string | undefined, toleranceSec = 7 * 24 * 3600) {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const t = Number(parts.t);
  if (!parts.v1 || Number.isNaN(t)) return false;
  if (Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(parts.v1, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function departmentSecret(masterSecret: string, departmentCode: string) {
  // One secret per department, derived so we do not have to store them.
  return createHmac('sha256', masterSecret).update(`dept:${departmentCode}`).digest('hex');
}
