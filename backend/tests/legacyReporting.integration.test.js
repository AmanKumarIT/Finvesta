const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const { randomUUID } = require('node:crypto');

// Opt-in only, against a disposable local database with the current schema.
// Example: LEGACY_REPORTING_TEST_URL=postgresql://...@localhost:55449/legacy_verify
const testUrl = process.env.LEGACY_REPORTING_TEST_URL;

test('legacy approval excludes reports and turnover, preserves admin history and normal descendants', { skip: !testUrl }, async () => {
  const parsed = new URL(testUrl);
  assert.ok(['localhost', '127.0.0.1'].includes(parsed.hostname), 'local test database required');
  assert.match(parsed.pathname, /test|verify/, 'explicit test database required');
  process.env.DATABASE_URL = testUrl;
  process.env.NODE_ENV = 'test';
  const prisma = require('../src/config/database');
  const cap = require('../src/services/CapService');
  const exports = require('../src/services/ExportService');
  const turnover = require('../src/services/TeamTurnoverService');
  const analytics = require('../src/services/AnalyticsService');
  const graphs = require('../src/services/GraphService');
  const referrals = require('../src/services/ReferralService');
  const admin = require('../src/services/AdminService');
  const wallet = require('../src/services/WalletService');
  const investments = require('../src/services/InvestmentService');
  const payments = require('../src/services/PaymentService');
  const withdrawals = require('../src/services/WithdrawalService');
  const ExcelJS = require('exceljs');
  const prefix = randomUUID();
  const ids = ['root', 'private', 'child', 'normal'].map(x => `${prefix}-${x}`);
  const [root, privateId, child, normal] = ids;
  const amounts = [100, 9000, 2000, 1000];
  const now = new Date();

  async function render(type, format) {
    const chunks = [];
    const output = new Writable({ write(chunk, encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
    output.setHeader = () => {};
    await exports.streamExport(output, { type, format });
    const buffer = Buffer.concat(chunks);
    if (format === 'csv') {
      const content = buffer.toString('utf8');
      const totals = content.trim().split('\r\n').at(-1).split(',');
      assert.ok(totals.includes(type === 'transactions' ? '6200.00' : '3100.00'), `${type} CSV total excludes private rows`);
      return content;
    }
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(buffer);
    const values = book.worksheets[0].getSheetValues();
    assert.ok(values.at(-1).includes(type === 'transactions' ? 6200 : 3100), `${type} Excel total excludes private rows`);
    return JSON.stringify(values);
  }

  try {
    for (let i = 0; i < ids.length; i++) {
      await prisma.user.create({ data: {
        id: ids[i], full_name: ids[i], email: `${ids[i]}@example.test`,
        phone: ids[i], password_hash: 'test-only', referral_code: ids[i],
        sponsor_id: i === 0 ? null : i === 2 ? privateId : root,
        wallet: { create: { principal_balance: amounts[i] } },
      } });
      await prisma.deposit.create({ data: { user_id: ids[i], amount: amounts[i], created_at: now, policy_version: 'LEGACY' } });
      await prisma.investmentPayment.create({ data: {
        user_id: ids[i], amount_entered: amounts[i], amount_credited: amounts[i],
        screenshot_url: 'test-only', status: 'approved',
      } });
      await prisma.withdrawal.create({ data: {
        user_id: ids[i], wallet_type: 'ROI', requested_amount: amounts[i],
        admin_charge: 0, net_amount: amounts[i], upi_id: 'test-only', status: 'APPROVED',
      } });
      for (const type of ['ROI', 'DIRECT_BONUS']) {
        await prisma.transaction.create({ data: {
          user_id: ids[i], type, wallet_type: 'ROI', amount: amounts[i], description: ids[i],
        } });
      }
    }
    assert.equal((await turnover.getTeamTurnover(root)).totalTurnover, 12100);
    await referrals.getDownlineTree(root);
    await analytics.getSummary();
    await graphs.getAdminPlatformGrowth();
    await analytics.recomputeLeaderboard();

    await cap.quickGrantLegacyRoi(privateId, { actorId: root });
    const team = await turnover.getTeamTurnover(root);
    assert.equal(team.totalTurnover, 3100);
    assert.equal(team.months[0].totalTurnover, 3100);
    assert.equal(team.levelBreakdown[1].totalDeposit, 2000, 'normal child remains at original depth');
    assert.equal((await turnover.getTeamTurnover(privateId)).selfDeposit, 0);
    assert.equal((await analytics.getSummary()).turnover.total, 3100);
    assert.equal((await analytics.getSummary()).turnover.month, 3100);
    const board = await analytics.getLeaderboard();
    assert.equal(board.entries.some(r => r.user_id === privateId), false);
    assert.equal(board.entries.find(r => r.user_id === root).total_turnover, 3100);
    assert.equal((await graphs.getAdminPlatformGrowth()).reduce((n, r) => n + r.revenue, 0), 3100);
    assert.equal((await graphs.getAdminDepositsVsWithdrawals()).reduce((n, r) => n + r.deposits, 0), 3100);
    const tree = await referrals.getDownlineTree(root);
    assert.equal(tree.levels[1].some(r => r.id === privateId), false);
    assert.equal(tree.levels[2].some(r => r.id === child), true);
    assert.equal((await admin.getUserReferralTree(root)).levels[1].some(r => r.id === privateId), true);

    for (const type of exports.listTypes()) {
      for (const format of ['csv', 'xlsx']) {
        const report = await render(type, format);
        assert.equal(report.includes(privateId), false, `${type}/${format} excludes private history`);
        assert.equal(report.includes(normal), true, `${type}/${format} keeps normal legacy-policy member`);
        assert.equal(report.includes('9000'), false, `${type}/${format} excludes private amount`);
      }
    }
    assert.equal((await wallet.getTransactions(privateId, {})).pagination.total, 2);
    assert.equal((await investments.getDeposits(privateId)).length, 1);
    assert.equal((await payments.getUserPayments(privateId)).length, 1);
    assert.equal((await withdrawals.getUserWithdrawals(privateId)).length, 1);
    assert.equal((await graphs.getUserEarningsGrowth(privateId)).length, 1);
    assert.equal((await graphs.getUserEarningsBreakdown(privateId)).length, 1);
    assert.equal((await graphs.getUserReferralIncome(privateId)).length, 1);
    const details = await admin.getUserFinancialDetails(privateId);
    assert.equal(details.investment.deposits.length, 1);
    assert.equal(details.activity.roi_history.length, 1);
    assert.equal(details.withdrawals.list.length, 1);

    await cap.setLegacyRoiOverride(privateId, { enable: false, reason: 'test revoke', actorId: root });
    assert.equal((await turnover.getTeamTurnover(root)).totalTurnover, 12100);
    const restored = [];
    const config = exports.prepare({ type: 'deposits' }).config;
    for await (const row of exports.iterateRows(config, {})) restored.push(row.user.full_name);
    assert.equal(restored.includes(privateId), true);
    await cap.setLegacyRoiOverride(privateId, { enable: true, reason: 'test grant', actorId: root });
    assert.equal((await turnover.getTeamTurnover(root)).totalTurnover, 3100);

    // Simulate another worker: no in-process invalidation on these mutations.
    // Readers must observe the committed audit revision, not their warm cache.
    await prisma.$transaction(async tx => {
      await tx.user.update({ where: { id: privateId }, data: { legacy_roi_override: false } });
      await tx.activationEvent.create({ data: { user_id: privateId, kind: 'LEGACY_ROI_OFF', reason: 'other worker' } });
    });
    assert.equal((await turnover.getTeamTurnover(root)).totalTurnover, 12100);
    await analytics.recomputeLeaderboard();
    await prisma.$transaction(async tx => {
      await tx.user.update({ where: { id: privateId }, data: { legacy_roi_override: true } });
      await tx.activationEvent.create({ data: { user_id: privateId, kind: 'LEGACY_ROI_ON', reason: 'old deployment' } });
    });
    assert.equal((await turnover.getTeamTurnover(root)).totalTurnover, 3100);
    assert.equal((await analytics.getLeaderboard()).entries.find(r => r.user_id === root).total_turnover, 3100);
  } finally {
    // Only this run's fixtures, in the explicitly local disposable database.
    for (const model of ['teamTurnoverRank', 'activationEvent', 'transaction', 'withdrawal', 'investmentPayment', 'deposit', 'wallet']) {
      await prisma[model].deleteMany({ where: { user_id: { in: ids } } });
    }
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  }
});
