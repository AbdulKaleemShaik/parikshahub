// Thin fetch wrapper: adds the token, turns error bodies into readable errors.

export interface User {
  sub: string;
  name: string;
  role: 'candidate' | 'admin' | 'controller' | 'finance' | 'expert' | 'reviewer' | 'hub' | 'department' | 'helpdesk';
  applicantId?: string;
  departmentCode?: string;
  hubId?: string;
}

const TOKEN_KEY = 'ph.token';
const USER_KEY = 'ph.user';

export function session(): { token: string; user: User } | null {
  const token = localStorage.getItem(TOKEN_KEY);
  const user = localStorage.getItem(USER_KEY);
  return token && user ? { token, user: JSON.parse(user) } : null;
}

export function saveSession(token: string, user: User) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function clearSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string | undefined,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown, raw?: { contentType: string; data: Blob }): Promise<T> {
  const headers: Record<string, string> = {};
  const s = session();
  if (s) headers.authorization = `Bearer ${s.token}`;
  let payload: BodyInit | undefined;
  if (raw) {
    headers['content-type'] = raw.contentType;
    payload = raw.data;
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`/api${path}`, { method, headers, body: payload });
  if (res.status === 204) return null as T;
  const text = await res.text();
  const data = text ? safeJson(text) : null;
  if (!res.ok) {
    if (res.status === 401 && s) clearSession();
    const d = data as { error?: string; message?: string; details?: unknown } | null;
    throw new ApiError(res.status, d?.error, d?.message ?? `Request failed (${res.status})`, d?.details);
  }
  return data as T;
}

function safeJson(t: string) {
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

export const api = {
  get: <T = any>(p: string) => request<T>('GET', p),
  post: <T = any>(p: string, body?: unknown) => request<T>('POST', p, body ?? {}),
  put: <T = any>(p: string, body: unknown) => request<T>('PUT', p, body),
  del: <T = any>(p: string) => request<T>('DELETE', p),
  upload: <T = any>(p: string, file: File) => request<T>('PUT', p, undefined, { contentType: file.type || 'application/octet-stream', data: file }),
};

// Protected images and files need the token, so they are fetched, not linked.
export async function fetchBlobUrl(path: string) {
  const s = session();
  const res = await fetch(`/api${path}`, { headers: s ? { authorization: `Bearer ${s.token}` } : {} });
  if (!res.ok) throw new ApiError(res.status, undefined, `Could not load (${res.status})`);
  return URL.createObjectURL(await res.blob());
}
