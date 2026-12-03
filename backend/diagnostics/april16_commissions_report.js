const fs = require('fs');
const path = require('path');
const prisma = require('../src/config/database');
const commissionService = require('../src/services/CommissionService');

function getISTWindow() {
  const start = new Date(Date.UTC(2026, 3, 15, 18, 30, 0));
  const end = new Date(Date.UTC(2026, 3, 16, 18, 30, 0));
  return { start, end };
}

function toCsvRow(fields) {
  return fields.map((value) => {
    if (value === null || value === undefined) return '';
    const str = String(value).replace(/"/g, '""');
    return `"${str}"`;
  }).join(',');
}

async function main() {
  const { start, end } = getISTWindow();
  const commissionTypes = commissionService.getAllCommissionTypes();

  const commissions = await prisma.transaction.findMany({
    where: {
      type: { in: commissionTypes },
      created_at: { gte: start, lt: end },
    },
    include: {
      user: { select: { full_name: true } },
    },
    orderBy: { created_at: 'asc' },
  });

  const outputDir = path.join(__dirname);
  const transactionsCsv = path.join(outputDir, 'april16_commissions.csv');
  const walletsCsv = path.join(outputDir, 'april16_commission_wallets.csv');

  const ROIReferenceIds = commissions.map((c) => c.reference_id).filter(Boolean);
  const roiMap = {};
  if (ROIReferenceIds.length > 0) {
    const roiTxns = await prisma.transaction.findMany({
      where: { id: { in: Array.from(new Set(ROIReferenceIds)) } },
      select: { id: true, user_id: true, amount: true, created_at: true, type: true },
    });
    roiTxns.forEach((roi) => {
      roiMap[roi.id] = roi;
    });
  }

  const transactionHeader = [
    'commission_id',
    'user_id',
    'user_name',
    'wallet_type',
    'commission_type',
    'amount',
    'reference_id',
    'reference_user_id',
    'reference_amount',
    'created_at',
    'description',
  ];

  const transactionRows = commissions.map((c) => {
    const roi = c.reference_id ? roiMap[c.reference_id] : null;
    return toCsvRow([
      c.id,
      c.user_id,
      c.user?.full_name ?? '',
      c.wallet_type,
      c.type,
      c.amount,
      c.reference_id,
      roi?.user_id ?? '',
      roi?.amount ?? '',
      c.created_at.toISOString(),
      c.description,
    ]);
  });

  fs.writeFileSync(transactionsCsv, [transactionHeader.join(','), ...transactionRows].join('\n'), 'utf8');

  const walletUserIds = Array.from(new Set(commissions.map((c) => c.user_id)));
  const wallets = await prisma.wallet.findMany({
    where: { user_id: { in: walletUserIds } },
    include: { user: { select: { full_name: true } } },
  });

  const walletHeader = ['user_id', 'user_name', 'referral_balance', 'total_commission_txns', 'total_commission_amount'];
  const walletStats = walletUserIds.map((userId) => {
    const wallet = wallets.find((w) => w.user_id === userId);
    const userComms = commissions.filter((c) => c.user_id === userId);
    return toCsvRow([
      userId,
      wallet?.user?.full_name ?? '',
      wallet?.referral_balance ?? '',
      userComms.length,
      userComms.reduce((sum, c) => sum + parseFloat(c.amount), 0).toFixed(4),
    ]);
  });

  fs.writeFileSync(walletsCsv, [walletHeader.join(','), ...walletStats].join('\n'), 'utf8');

  console.log('Generated report files:');
  console.log('  ' + transactionsCsv);
  console.log('  ' + walletsCsv);
  console.log('Total commission transactions:', commissions.length);
  console.log('Total impacted wallets:', walletUserIds.length);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
