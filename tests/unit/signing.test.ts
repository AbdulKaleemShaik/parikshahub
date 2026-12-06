import { describe, expect, it } from 'vitest';
import { departmentSecret, sign, verify } from '../../src/common/signing';

describe('webhook signatures', () => {
  const body = JSON.stringify({ revisionNo: 2, selected: ['SSRB260000001'] });

  it('verifies what it signed', () => {
    expect(verify('s3cret', body, sign('s3cret', body))).toBe(true);
  });

  it('rejects a changed body, a wrong secret, a missing header and a stale timestamp', () => {
    const h = sign('s3cret', body);
    expect(verify('s3cret', body.replace('2', '3'), h)).toBe(false);
    expect(verify('other', body, h)).toBe(false);
    expect(verify('s3cret', body, undefined)).toBe(false);
    const old = sign('s3cret', body, Math.floor(Date.now() / 1000) - 8 * 24 * 3600);
    expect(verify('s3cret', body, old)).toBe(false);
  });

  it('gives every department its own key', () => {
    expect(departmentSecret('m', 'D01')).not.toBe(departmentSecret('m', 'D02'));
  });
});
