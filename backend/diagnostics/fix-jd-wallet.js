// SECURITY: this script used to carry the production Postgres password inline,
// which meant anyone who cloned the repo held production credentials and a
// careless `node diagnostics/<this>` hit the live database by accident. It now
// reads DATABASE_URL from the environment and refuses to run without one.
//
// That password is in this repository's git history and MUST BE ROTATED.

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Run this deliberately, for example:');
  console.error('  DATABASE_URL="postgresql://..." node diagnostics/fix-jd-wallet.js');
  process.exit(1);
}

const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function fixJdWallet() {
  try {
    // Find Jd's user
    const jd = await prisma.user.findFirst({ where: { full_name: 'Jd' } });
    console.log('Found Jd:', jd.id);
    
    // Fix wallet: move 200 from principal to roi
    await prisma.wallet.update({
      where: { user_id: jd.id },
      data: {
        principal_balance: { decrement: 200 },
        roi_balance: { increment: 200 }
      }
    });
    
    // Update the transaction record
    await prisma.transaction.updateMany({
      where: { user_id: jd.id, type: 'ROI' },
      data: { wallet_type: 'ROI' }
    });
    
    const wallet = await prisma.wallet.findUnique({ where: { user_id: jd.id } });
    console.log('Fixed Jd wallet:');
    console.log('Principal:', wallet.principal_balance.toString());
    console.log('ROI:', wallet.roi_balance.toString());
    
  } catch (error) {
    console.error('Error:', error.message);
  } finally {
    await prisma.$disconnect();
  }
}

fixJdWallet();
