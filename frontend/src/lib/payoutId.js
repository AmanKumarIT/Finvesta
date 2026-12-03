/**
 * Sanity check for the payout destination a member types into the withdraw
 * form — a UPI ID, or a BEP20 wallet address (members use the same field for
 * both). The admin pays whatever is written there, so a mistyped value means
 * a payment sent to the wrong place.
 *
 * Returns a message when the value is clearly a mistyped UPI ID or wallet
 * address, otherwise null. It only rejects what it is sure about: anything it
 * does not recognise (a UPI number, another kind of address) passes, because
 * blocking a real destination would stop the member withdrawing at all.
 */
export function payoutIdProblem(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return 'Enter your UPI ID or wallet address';
  if (/\s/.test(value)) return 'Remove the spaces — a UPI ID or wallet address has none';

  if (/^0x/i.test(value)) {
    if (!/^0x[0-9a-f]*$/i.test(value)) {
      return 'This wallet address has a character that cannot be in a BEP20 address — copy and paste it again';
    }
    if (value.length !== 42) {
      return `A BEP20 address is 42 characters long — this one is ${value.length}. Copy and paste it again`;
    }
    return null;
  }

  if (value.includes('@')) {
    if (!/^[a-z0-9._-]{2,}@[a-z][a-z0-9.-]+$/i.test(value)) {
      return 'This UPI ID does not look right — it should be like name@bank';
    }
    return null;
  }

  return null;
}
