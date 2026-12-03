// SECURITY: this script used to carry the production Postgres password inline,
// which meant anyone who cloned the repo held production credentials and a
// careless `node diagnostics/<this>` hit the live database by accident. It now
// reads DATABASE_URL from the environment and refuses to run without one.
//
// That password is in this repository's git history and MUST BE ROTATED.

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Run this deliberately, for example:');
  console.error('  DATABASE_URL="postgresql://..." node diagnostics/fix-crypto-king.js');
  process.exit(1);
}

const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');

const prisma = new PrismaClient();

async function fixCryptoKing() {
  try {
    const user = await prisma.user.findFirst({
      where: { full_name: { contains: 'Crypto' } },
      include: { 
        wallet: true,
        deposits: { where: { is_active: true } }
      }
    });
    
    console.log('=== Crypto King Current State ===');
    console.log('Name:', user.full_name);
    console.log('Principal:', user.wallet.principal_balance);
    console.log('ROI Balance:', user.wallet.roi_balance);
    console.log('Deposit Amount:', user.deposits[0]?.amount);
    
    // Calculate correct ROI based on principal (₹20,000)
    // Current ROI credited: ₹100 (1% of ₹10,000)
    // Correct ROI should be: ₹200 (1% of ₹20,000)
    // Need to add: ₹100 more
    
    const currentRoi = new Decimal(user.wallet.roi_balance);
    const correctRoi = new Decimal('200'); // 1% of 20000
    const difference = correctRoi.sub(currentRoi);
    
    console.log('\n=== Correction Needed ===');
    console.log('Current ROI Balance:', currentRoi.toString());
    console.log('Correct ROI (1% of 20000):', correctRoi.toString());
    console.log('Difference to add:', difference.toString());
    
    if (difference.gt(0)) {
      // Update wallet
      await prisma.wallet.update({
        where: { user_id: user.id },
        data: { roi_balance: correctRoi }
      });
      
      // Add correction transaction
      await prisma.transaction.create({
        data: {
          user_id: user.id,
          type: 'ROI',
          wallet_type: 'ROI',
          amount: difference,
          description: 'ROI correction - adjusted to 1% of ₹20,000 principal'
        }
      });
      
      console.log('\n✅ Correction applied!');
      console.log('Added ₹' + difference.toString() + ' to ROI balance');
      
      // Verify
      const updated = await prisma.wallet.findUnique({
        where: { user_id: user.id }
      });
      console.log('New ROI Balance:', updated.roi_balance);
    } else {
      console.log('\nNo correction needed.');
    }
    
  } catch (error) {
    console.error('Error:', error);
  } finally {
    await prisma.$disconnect();
  }
}

fixCryptoKing();
