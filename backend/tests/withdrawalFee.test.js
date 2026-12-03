require('./helpers/testEnv');

// The withdrawal admin charge. Owner rule, 2 Oct 2026: 3% (was 5%) on ROI and
// referral withdrawals, nothing on principal. The rate must live in exactly one
// place on the server, or a request and its confirmation email can disagree.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ADMIN_CHARGE_RATE, adminChargeFor } = require('../src/utils/withdrawalFee');
const { readSource, codeOnly } = require('./helpers/source');

test('the admin charge rate is 3%', () => {
  assert.ok(ADMIN_CHARGE_RATE.eq('0.03'));
});

test('ROI and referral withdrawals are charged 3% of the requested amount', () => {
  for (const walletType of ['ROI', 'REFERRAL']) {
    const { admin_charge, net_amount } = adminChargeFor(walletType, 10000);
    assert.ok(admin_charge.eq('300'), `${walletType} charge`);
    assert.ok(net_amount.eq('9700'), `${walletType} net`);
  }
});

test('principal withdrawals carry no admin charge', () => {
  const { admin_charge, net_amount } = adminChargeFor('PRINCIPAL', 50000);
  assert.ok(admin_charge.eq(0));
  assert.ok(net_amount.eq('50000'));
});

test('charge and net always add back to the requested amount, to the paisa', () => {
  const { admin_charge, net_amount } = adminChargeFor('ROI', '1234.56');
  assert.ok(admin_charge.eq('37.0368'));
  assert.ok(admin_charge.add(net_amount).eq('1234.56'));
});

test('a combined request is charged the same in total as its two legs', () => {
  const roi = adminChargeFor('ROI', 1500);
  const referral = adminChargeFor('REFERRAL', 2500);
  const total = adminChargeFor('ROI', 4000);
  assert.ok(roi.admin_charge.add(referral.admin_charge).eq(total.admin_charge));
});

test('the request path and the confirmation email both take the rate from withdrawalFee', () => {
  for (const file of ['src/services/WithdrawalService.js', 'src/routes/withdrawal.js']) {
    const code = codeOnly(readSource(file));
    assert.match(code, /adminChargeFor\(/, `${file} uses adminChargeFor`);
    assert.doesNotMatch(code, /0\.05|0\.03/, `${file} must not hard-code a charge rate`);
  }
});
