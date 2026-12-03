// Income withdrawals incur a charge. Approval pays the net amount stored
// on the request, so rate changes apply only to new requests. Keep the
// preview in frontend/src/pages/Wallet.jsx in sync.
const { Decimal } = require('@prisma/client/runtime/library');

const ADMIN_CHARGE_RATE = new Decimal('0.03');

/** { admin_charge, net_amount } as Decimals for a request of `amount` from `walletType`. */
function adminChargeFor(walletType, amount) {
  const requested = new Decimal(amount);
  const admin_charge = walletType === 'PRINCIPAL' ? new Decimal(0) : requested.mul(ADMIN_CHARGE_RATE);
  return { admin_charge, net_amount: requested.sub(admin_charge) };
}

module.exports = { ADMIN_CHARGE_RATE, adminChargeFor };
