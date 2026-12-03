const prisma = require('../src/config/database');

(async () => {
  try {
    const runs = await prisma.roiRun.findMany({
      orderBy: { executed_at: 'desc' },
      take: 5
    });
    console.log('Recent ROI runs:', runs.length > 0 ? runs : 'None');

    const deposits = await prisma.deposit.findMany({ take: 5 });
    console.log('Active deposits:', deposits.length);

    const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
    console.log('ROI settings:', settings);

  } catch (e) {
    console.error('Error:', e.message);
  } finally {
    await prisma.$disconnect();
  }
})();
