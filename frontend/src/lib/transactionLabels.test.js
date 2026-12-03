import { describe, it, expect } from 'vitest';
import { txTypeLabel } from './transactionLabels';

describe('txTypeLabel', () => {
  it('titles known member types from the map', () => {
    expect(txTypeLabel('ROI')).toBe('ROI Distribution');
    expect(txTypeLabel('DEPOSIT')).toBe('Deposit');
    expect(txTypeLabel('ADMIN_CHARGE')).toBe('Admin Fee');
    expect(txTypeLabel('L7_COMMISSION')).toBe('Level 7 Commission');
  });

  it('an admin top-up reads as a deposit', () => {
    expect(txTypeLabel('ADMIN_PRINCIPAL_ADD')).toBe('Deposit');
  });

  it('an admin principal cut reads as a plain principal withdrawal', () => {
    expect(txTypeLabel('ADMIN_PRINCIPAL_WITHDRAWAL')).toBe('Principal Withdrawal');
    expect(txTypeLabel('ADMIN_PRINCIPAL_WITHDRAWAL').toLowerCase()).not.toContain('admin');
  });

  it('never shows an admin type name, even one it does not know', () => {
    for (const t of ['ADMIN_CYCLE_RECALC', 'ADMIN_CAP_OVERRIDE', 'ADMIN_PRINCIPAL_REVERSAL', 'ADMIN_SOMETHING_NEW']) {
      expect(txTypeLabel(t)).toBe('Wallet Update');
      expect(txTypeLabel(t).toLowerCase()).not.toContain('admin');
    }
  });

  it('humanizes any other unknown type instead of printing it raw', () => {
    expect(txTypeLabel('SOME_NEW_TYPE')).toBe('Some New Type');
    expect(txTypeLabel(undefined)).toBe('Transaction');
  });
});
