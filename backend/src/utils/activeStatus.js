const { Decimal } = require('@prisma/client/runtime/library');

// Active-member rule (single source of truth)
// A user is active, and therefore eligible to earn daily ROI and
// referral/level commissions, only while their live wallet principal balance
// is at least MIN_ACTIVE_PRINCIPAL.
//
// This is the SPONSOR-side test and it asks only about money. It is NOT the
// same question as ActivationService.isMemberActivated, which asks whether a
// member's ID has been activated by an approved shopping bill. Both read as
// "is this member active"; they gate different things and must not be
// substituted for one another.
//
// Strictly below the threshold => inactive => earns nothing.
// Exactly the threshold        => active.
//
// Keep this number centralized so the income policy changes in one place.
const MIN_ACTIVE_PRINCIPAL = new Decimal('1000');

/**
 * True when the given principal balance qualifies the user as active.
 * Accepts a Decimal, string, or number. Null/undefined/invalid => inactive.
 */
function isActivePrincipal(principalBalance) {
  try {
    return new Decimal(principalBalance ?? 0).gte(MIN_ACTIVE_PRINCIPAL);
  } catch (_err) {
    return false;
  }
}

module.exports = { MIN_ACTIVE_PRINCIPAL, isActivePrincipal };
