import { beforeAll, describe, expect, it } from 'vitest';
import { api, ApiError, as, waitFor } from '../../scenarios/client';
import { makeCtx, registerCandidate } from '../../scenarios/fixtures';

// Invariant 10: no one sees another candidate's personal details, photo or
// answer sheet. Candidate endpoints take identity only from the token, so the
// checks are: a candidate cannot reach staff endpoints, cannot name another
// candidate anywhere, and public endpoints show nothing personal.

const status = (p: Promise<unknown>) => p.then(() => 200).catch((e: ApiError) => e.status);

let a: Awaited<ReturnType<typeof registerCandidate>>;
let b: Awaited<ReturnType<typeof registerCandidate>>;

beforeAll(async () => {
  await waitFor('platform', async () => (await api.get('/api/query/clock')).now, 120_000, 1000);
  const ctx = makeCtx(Date.now() % 100_000, 'tiny', true);
  a = await registerCandidate(ctx);
  b = await registerCandidate(ctx);
}, 130_000);

describe('invariant 10: privacy', () => {
  it('a candidate cannot use staff or helpdesk lookups to read someone else', async () => {
    for (const path of [
      `/api/applicant/admin/applicants?q=${b.regNo}`,
      `/api/query/helpdesk/candidates/${b.regNo}`,
      `/api/exam/admin/candidates/${b.regNo}`,
      `/api/payment/admin/payments?applicantId=${b.applicantId}`,
      `/api/notification/helpdesk/${b.regNo}`,
      '/api/query/merit',
      '/api/exam/admin/allocations',
    ]) {
      expect(await status(api.get(path, a.token)), path).toBe(403);
    }
  });

  it('own-data endpoints only ever return the caller', async () => {
    const me = await api.get('/api/applicant/me', a.token);
    expect(me.regNo).toBe(a.regNo);
    // Query strings that try to name someone else are ignored.
    const again = await api.get(`/api/applicant/me?applicantId=${b.applicantId}&regNo=${b.regNo}`, a.token);
    expect(again.regNo).toBe(a.regNo);
  });

  it("nobody can read another candidate's photo or answer sheet", async () => {
    // There is no candidate endpoint that takes an id; the staff ones refuse candidates.
    expect(await status(api.get(`/api/evaluation/review/sheets/any/image`, a.token))).toBe(403);
    expect(await status(api.get('/api/applicant/me/photo'))).toBe(401);
  });

  it('the public result lookup needs the date of birth and does not say which part was wrong', async () => {
    const wrongDob = await status(api.get(`/api/query/results/${b.regNo}?dob=1900-01-01`));
    const unknown = await status(api.get(`/api/query/results/SSRB269999999?dob=${b.dob}`));
    expect(wrongDob).toBe(404);
    expect(unknown).toBe(404);
  });

  it('staff roles are scoped too: a department cannot look up candidates', async () => {
    const dept = await api.post('/api/applicant/auth/login', { username: 'd01', password: 'dept@123' });
    expect(await status(api.get(`/api/query/helpdesk/candidates/${a.regNo}`, dept.token))).toBe(403);
    expect(await status(api.get('/api/applicant/me', await as('helpdesk')))).toBe(403);
  });
});
