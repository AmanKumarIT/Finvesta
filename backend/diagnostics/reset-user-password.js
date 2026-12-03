/**
 * Admin password reset helper.
 *
 * Usage:
 *   node diagnostics/reset-user-password.js <email> <newPassword>
 *
 * Hashes the new password with bcrypt(12) and writes it into User.password_hash.
 * Designed for support cases where a user has forgotten their password.
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const bcrypt = require('bcrypt');
const prisma = require('../src/config/database');

(async () => {
  const email = process.argv[2];
  const newPassword = process.argv[3];

  if (!email || !newPassword) {
    console.error('Usage: node diagnostics/reset-user-password.js <email> <newPassword>');
    process.exit(1);
  }
  if (newPassword.length < 6) {
    console.error('Password must be at least 6 characters.');
    process.exit(1);
  }

  const user = await prisma.user.findUnique({
    where: { email: email.toLowerCase() },
    select: { id: true, email: true, full_name: true },
  });

  if (!user) {
    console.error(`User not found: ${email}`);
    process.exit(1);
  }

  const password_hash = await bcrypt.hash(newPassword, 12);
  await prisma.user.update({
    where: { id: user.id },
    data: { password_hash },
  });

  console.log(`Password reset for ${user.full_name} <${user.email}>.`);
  console.log(`New password: ${newPassword}`);
  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
