import { afterEach, describe, expect, it } from 'vitest';
import { buildEventData, readEvent, type ApplicantV1, type ApplicantV2, type EventEnvelope } from '../../src/common/events';

const v2: ApplicantV2 = {
  applicantId: '7c0c7d0e-7a3e-4d1b-9f0a-1d2b3c4d5e6f',
  regNo: 'SSRB260000001',
  fullName: 'Asha Rao',
  dob: '1998-04-12',
  contact: { phone: '9000000001', email: 'asha@example.test' },
  districtPrefs: [4, 9, 1],
  accessibility: { groundFloor: true, scribe: false },
  feeWaived: false,
  submittedAt: '2026-11-01T10:00:00.000Z',
  photoKey: null,
  photoVersion: 0,
};

const envelope = (version: number, data: unknown, compat?: Record<string, unknown>): EventEnvelope => ({
  id: 'e1',
  type: 'applicant.registered',
  version,
  occurredAt: '2026-11-01T10:00:00.000Z',
  producer: 'applicant',
  traceId: 't',
  data,
  compat,
});

afterEach(() => {
  delete process.env.EVENT_VERSIONS;
});

describe('event versions (scenario 17)', () => {
  it('a new producer emits v2 and a v1 copy for consumers not yet upgraded', () => {
    const built = buildEventData('applicant.registered', v2);
    expect(built.version).toBe(2);
    expect((built.compat?.['1'] as ApplicantV1).name).toBe('Asha Rao');
  });

  it('an old consumer that only knows v1 reads the compat copy of a v2 event', () => {
    const built = buildEventData('applicant.registered', v2);
    const seen = readEvent<ApplicantV1>(envelope(2, built.data, built.compat), 1, [1]);
    expect(seen).toMatchObject({ name: 'Asha Rao', phone: '9000000001', needsGroundFloor: true });
  });

  it('a new consumer reads a v1 event from an old producer by upcasting it', () => {
    process.env.EVENT_VERSIONS = 'applicant.registered:1';
    const built = buildEventData('applicant.registered', v2);
    expect(built.version).toBe(1);
    const seen = readEvent<ApplicantV2>(envelope(1, built.data), 2);
    expect(seen).toMatchObject({ fullName: 'Asha Rao', contact: { phone: '9000000001', email: null }, accessibility: { groundFloor: true } });
  });

  it('refuses, permanently, an event it has no way to read', () => {
    expect(() => readEvent(envelope(3, { anything: 1 }), 2, [1, 2])).toThrow(/Cannot read/);
  });
});
