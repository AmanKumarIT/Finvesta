require('dotenv').config();

const prisma = require('./config/database');
const bcrypt = require('bcrypt');


async function seed() {
  console.log('Seeding database...');

  const rawPassword = process.env.ADMIN_PASSWORD;
  if (!rawPassword || rawPassword.length < 8) {
    console.error('ERROR: ADMIN_PASSWORD env var is required (min 8 chars).');
    console.error('  Example:  ADMIN_PASSWORD="admin123" npm run seed');
    process.exit(1);
  }

  const adminEmail = process.env.ADMIN_EMAIL || 'admin@futuregrowth.com';

  // Create system settings
  await prisma.systemSetting.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1, daily_roi_percentage: 0.5 },
  });

  // Create admin user
  const adminPassword = await bcrypt.hash(rawPassword, 12);
  const admin = await prisma.user.upsert({
    where: { email: adminEmail },
    update: {},
    create: {
      full_name: 'Platform Admin',
      email: adminEmail,
      phone: '+1000000000',
      password_hash: adminPassword,
      referral_code: 'TFG00001',
      role: 'admin',
    },
  });

  // Create wallet for admin
  await prisma.wallet.upsert({
    where: { user_id: admin.id },
    update: {},
    create: { user_id: admin.id },
  });

  console.log('Seed completed.');
  console.log(`Admin email: ${adminEmail}`);
  console.log('Admin password: (not shown — use what you set in ADMIN_PASSWORD)');
}

seed()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
