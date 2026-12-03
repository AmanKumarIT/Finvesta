import { describe, it, expect } from 'vitest';
import {
  raiseOutsideTopup, principalWithdrawn, describePrincipalChange, isAdminDeduction, hasPayoutDestination,
  defaultPrincipalMode, underThreeXCap, topupCutBlockedHint,
} from './adminPrincipal';

const fmt = (v) => Number(v).toFixed(2);

const running = { open_cycles: 1, finished_cycle_principal: '0.00' };
const finished = { open_cycles: 0, finished_cycle_principal: '50000.00' };
const legacy = { open_cycles: 0, finished_cycle_principal: '0.00' };

describe('defaultPrincipalMode', () => {
  it('a raise, an unchanged amount or an unreadable amount is always a Top-up', () => {
    expect(defaultPrincipalMode('450000.00', '500000', running)).toBe('TOPUP');
    expect(defaultPrincipalMode('450000.00', '450000', running)).toBe('TOPUP');
    expect(defaultPrincipalMode('450000.00', '', running)).toBe('TOPUP');
    expect(defaultPrincipalMode('450000.00', 'abc', running)).toBe('TOPUP');
  });

  it('a cut on a member with a running 3X cycle pre-selects Recalculate', () => {
    expect(defaultPrincipalMode('450000.00', '400000', running)).toBe('RECALCULATE');
  });

  it('a cut on a legacy member, or one whose cycles are all finished, stays Top-up', () => {
    expect(defaultPrincipalMode('450000.00', '400000', legacy)).toBe('TOPUP');
    expect(defaultPrincipalMode('450000.00', '400000', finished)).toBe('TOPUP');
    expect(defaultPrincipalMode('450000.00', '400000', undefined)).toBe('TOPUP');
  });
});

describe('topupCutBlockedHint', () => {
  it('knows who is under the cap', () => {
    expect(underThreeXCap(running)).toBe(true);
    expect(underThreeXCap(finished)).toBe(true);
    expect(underThreeXCap(legacy)).toBe(false);
    expect(underThreeXCap(undefined)).toBe(false);
  });

  it('says a Top-up-mode cut on a 3X member is saved as Recalculate (running cycle) or Correction', () => {
    const r = topupCutBlockedHint('TOPUP', '450000.00', '400000', running, false);
    expect(r).toContain('will be saved as Recalculate 3X cycle');
    expect(r).toContain('Override the 3X payout cap');
    expect(r).toContain('uplines keep their referral bonus');
    expect(r).not.toContain('refused');
    const f = topupCutBlockedHint(undefined, '450000.00', '400000', finished, false);
    expect(f).toContain('will be saved as a Correction');
    expect(f).not.toContain('Recalculate');
  });

  it('is silent for a raise, a legacy member, another mode or an override', () => {
    expect(topupCutBlockedHint('TOPUP', '450000.00', '500000', running, false)).toBeNull();
    expect(topupCutBlockedHint('TOPUP', '450000.00', '450000', running, false)).toBeNull();
    expect(topupCutBlockedHint('TOPUP', '450000.00', '400000', legacy, false)).toBeNull();
    expect(topupCutBlockedHint('RECALCULATE', '450000.00', '400000', running, false)).toBeNull();
    expect(topupCutBlockedHint('CORRECTION', '450000.00', '400000', running, false)).toBeNull();
    expect(topupCutBlockedHint('TOPUP', '450000.00', '400000', running, true)).toBeNull();
  });
});

describe('raiseOutsideTopup', () => {
  it('flags a raise in Correction or Recalculate', () => {
    expect(raiseOutsideTopup('CORRECTION', '50000.00', '60000')).toBe(true);
    expect(raiseOutsideTopup('RECALCULATE', '50000.00', '50000.01')).toBe(true);
  });

  it('never flags Top-up, a cut or an unchanged amount (the Recalculate re-sync)', () => {
    expect(raiseOutsideTopup('TOPUP', '50000.00', '60000')).toBe(false);
    expect(raiseOutsideTopup(undefined, '50000.00', '60000')).toBe(false);
    expect(raiseOutsideTopup('CORRECTION', '50000.00', '40000')).toBe(false);
    expect(raiseOutsideTopup('RECALCULATE', '50000.00', '50000')).toBe(false);
    expect(raiseOutsideTopup('RECALCULATE', '50000.00', 'abc')).toBe(false);
  });
});

describe('principalWithdrawn', () => {
  it('reads the explicit withdrawal fields only', () => {
    expect(principalWithdrawn({ withdrawn: '2500.00' })).toBe(2500);
    expect(principalWithdrawn({ withdrawal: { net_amount: '100.00' } })).toBe(100);
    expect(principalWithdrawn({ principal_diff: '-2500.00', reduced: '2500.00' })).toBe(0);
    expect(principalWithdrawn(null)).toBe(0);
  });
});

describe('describePrincipalChange', () => {
  it('describes a top-up as before', () => {
    expect(describePrincipalChange({ invested: '10000.00', bonus_paid: '600.00' }, { Rs: 'Rs', fmt }))
      .toEqual(['Rs10000.00 added as a top-up — Rs600.00 referral bonus paid']);
    expect(describePrincipalChange({ invested: '10000.00', bonus_deferred: true }, { Rs: 'Rs', fmt }))
      .toEqual(['Rs10000.00 added as a top-up (referral bonus waits for ID activation)']);
  });

  it('describes a cut as a principal withdrawal, once', () => {
    const parts = describePrincipalChange(
      { mode: 'CORRECTION', principal_diff: '-2500.00', corrected: '-2500.00', withdrawn: '2500.00' },
      { Rs: 'Rs', fmt },
    );
    expect(parts).toHaveLength(1);
    expect(parts[0]).toContain('Rs2500.00');
    expect(parts[0]).toContain('recorded as a principal withdrawal');
    expect(parts[0]).toContain('uplines keep their referral bonus');
  });

  it('keeps the old correction wording when the server books no withdrawal', () => {
    expect(describePrincipalChange({ mode: 'CORRECTION', corrected: '-2500.00' }, { Rs: 'Rs', fmt }))
      .toEqual(['principal corrected by Rs-2500.00 (no bonus)']);
  });

  it('adds the withdrawal to a Recalculate cut alongside the cycle summary', () => {
    const parts = describePrincipalChange({
      mode: 'RECALCULATE',
      withdrawn: '5000.00',
      cycles: [{ new_max_eligible: '135000.00', remaining: '100000.00', closed: false }],
    }, { Rs: 'Rs', fmt });
    expect(parts).toEqual([
      'Rs5000.00 taken out of principal and recorded as a principal withdrawal (uplines keep their referral bonus)',
      '3X cycle recalculated: ceiling Rs135000.00, Rs100000.00 left',
    ]);
  });

  it('a re-sync with no cycles reads as unchanged', () => {
    expect(describePrincipalChange({ mode: 'RECALCULATE', cycles: [] })).toEqual(['3X cycle unchanged']);
    expect(describePrincipalChange(undefined)).toEqual([]);
  });
});

describe('admin deduction rows', () => {
  it('is an admin deduction only for source ADMIN', () => {
    expect(isAdminDeduction({ source: 'ADMIN' })).toBe(true);
    expect(isAdminDeduction({ source: null })).toBe(false);
    expect(isAdminDeduction({})).toBe(false);
  });

  it('shows the payout destination only for a member request with a UPI ID', () => {
    expect(hasPayoutDestination({ upi_id: 'a@ybl' })).toBe(true);
    expect(hasPayoutDestination({ upi_id: null })).toBe(false);
    expect(hasPayoutDestination({ upi_id: 'a@ybl', source: 'ADMIN' })).toBe(false);
  });
});
