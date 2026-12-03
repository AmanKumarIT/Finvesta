const prisma = require('./src/config/database');

(async () => {
  try {
    const result = await prisma.transaction.deleteMany({});
    console.log('Deleted transactions:', result.count);
  } catch (e) {
    console.error('Error:', e.message);
  } finally {
    await prisma.$disconnect();
  }
})();
