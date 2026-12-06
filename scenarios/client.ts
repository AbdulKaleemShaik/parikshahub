// Minimal HTTP client for driving the platform from outside, exactly as a
// reviewer would: only documented public endpoints.

export const PH_URL = process.env.PH_URL ?? 'http://localhost:8080';
export const SIM_URL = process.env.SIM_URL ?? 'http://localhost:4000';

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: any,
    message: string,
  ) {
    super(message);
  }
}

async function request(base: string, method: string, path: string, body?: unknown, token?: string, extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = { ...extraHeaders };
  if (body !== undefined && !(body instanceof Buffer)) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : body instanceof Buffer ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // not JSON (PDF, SVG)
  }
  if (!res.ok) throw new ApiError(res.status, parsed, `${method} ${path} -> ${res.status}: ${typeof parsed === 'string' ? parsed.slice(0, 200) : JSON.stringify(parsed).slice(0, 300)}`);
  return parsed;
}

export const api = {
  get: (path: string, token?: string) => request(PH_URL, 'GET', path, undefined, token),
  post: (path: string, body: unknown, token?: string, headers?: Record<string, string>) => request(PH_URL, 'POST', path, body ?? {}, token, headers),
  put: (path: string, body: unknown, token?: string, headers?: Record<string, string>) => request(PH_URL, 'PUT', path, body, token, headers),
  del: (path: string, token?: string) => request(PH_URL, 'DELETE', path, undefined, token),
};

export const sim = {
  get: (path: string) => request(SIM_URL, 'GET', path),
  post: (path: string, body?: unknown) => request(SIM_URL, 'POST', path, body ?? {}),
};

const tokens = new Map<string, string>();

export async function login(username: string, password: string) {
  const key = `${username}:${password}`;
  if (!tokens.has(key)) {
    const res = await api.post('/api/applicant/auth/login', { username, password });
    tokens.set(key, res.token);
  }
  return tokens.get(key)!;
}

export const DEMO_PASSWORDS: Record<string, string> = {
  admin: 'admin@123',
  controller: 'controller@123',
  finance: 'finance@123',
  expert: 'expert@123',
  reviewer: 'reviewer@123',
  helpdesk: 'helpdesk@123',
};

export const as = (role: keyof typeof DEMO_PASSWORDS) => login(role, DEMO_PASSWORDS[role]);

export function forgetTokens() {
  tokens.clear();
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Poll until `check` returns a truthy value (which is returned), or fail.
export async function waitFor<T>(what: string, check: () => Promise<T | undefined | null | false>, timeoutMs = 120_000, everyMs = 500): Promise<T> {
  const started = Date.now();
  let lastErr: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      const v = await check();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(everyMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${what}${lastErr ? ` (last error: ${(lastErr as Error).message})` : ''}`);
}
