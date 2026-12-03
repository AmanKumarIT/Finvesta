import { describe, it, expect } from 'vitest';
import { payoutIdProblem } from './payoutId';

const BEP20 = '0x7a3F9c2B1d4E5f60718293aBcDeF0123456789Ab';

describe('payoutIdProblem', () => {
  it('accepts a normal UPI ID', () => {
    expect(payoutIdProblem('rahul.sharma@okhdfcbank')).toBeNull();
    expect(payoutIdProblem('9876543210@ybl')).toBeNull();
    expect(payoutIdProblem('  name@upi  ')).toBeNull();
  });

  it('accepts a full BEP20 address in any letter case', () => {
    expect(payoutIdProblem(BEP20)).toBeNull();
    expect(payoutIdProblem(BEP20.toLowerCase())).toBeNull();
  });

  it('rejects an empty value', () => {
    expect(payoutIdProblem('')).toMatch(/Enter your UPI ID/);
    expect(payoutIdProblem('   ')).toMatch(/Enter your UPI ID/);
    expect(payoutIdProblem(undefined)).toMatch(/Enter your UPI ID/);
  });

  it('rejects a BEP20 address with a character missing or extra', () => {
    expect(payoutIdProblem(BEP20.slice(0, -1))).toMatch(/42 characters long — this one is 41/);
    expect(payoutIdProblem(`${BEP20}a`)).toMatch(/this one is 43/);
  });

  it('rejects a BEP20 address with a character that cannot be in one', () => {
    expect(payoutIdProblem(`${BEP20.slice(0, -1)}Z`)).toMatch(/cannot be in a BEP20 address/);
    expect(payoutIdProblem(`${BEP20.slice(0, 20)}O${BEP20.slice(21)}`)).toMatch(/cannot be in a BEP20 address/);
  });

  it('rejects spaces inside the value', () => {
    expect(payoutIdProblem('rahul sharma@okaxis')).toMatch(/Remove the spaces/);
    expect(payoutIdProblem(`${BEP20.slice(0, 10)} ${BEP20.slice(10)}`)).toMatch(/Remove the spaces/);
  });

  it('rejects a UPI ID with nothing before or after the @', () => {
    expect(payoutIdProblem('@okaxis')).toMatch(/does not look right/);
    expect(payoutIdProblem('rahul@')).toMatch(/does not look right/);
    expect(payoutIdProblem('rahul@@okaxis')).toMatch(/does not look right/);
  });

  it('lets through anything it does not recognise, rather than block a real destination', () => {
    expect(payoutIdProblem('9876543210')).toBeNull();
    expect(payoutIdProblem('TXYZa1b2c3d4e5f6g7h8i9j0k1l2m3n4o5')).toBeNull();
  });
});
