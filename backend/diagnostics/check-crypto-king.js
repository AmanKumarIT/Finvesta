// SECURITY: this script used to carry the production Postgres password inline,
// which meant anyone who cloned the repo held production credentials and a
// careless `node diagnostics/<this>` hit the live database by accident. It now
// reads DATABASE_URL from the environment and refuses to run without one.
//
// That password is in this repository's git history and MUST BE ROTATED.

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Run this deliberately, for example:');
  console.error('  DATABASE_URL="postgresql://..." node diagnostics/check-crypto-king.js');
  process.exit(1);
}

const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function checkCryptoKing() {
  try {
    const user = await prisma.user.findFirst({ 
      where: { full_name: { contains: 'Crypto' } },
      include: { wallet: true }
    });
    
    console.log('=== Crypto King Profile ===');
    console.log('Name:', user.full_name);
    console.log('Email:', user.email);
    console.log('Referral Code:', user.referral_code);
    console.log('Created:', user.created_at);
    
    console.log('\n=== Wallet Balances ===');
    console.log('Principal: ₹' + user.wallet.principal_balance.toString());
    console.log('ROI: ₹' + user.wallet.roi_balance.toString());
    console.log('Referral: ₹' + user.wallet.referral_balance.toString());
    
    const deposits = await prisma.deposit.findMany({ where: { user_id: user.id } });
    console.log('\n=== Deposits ===');
    deposits.forEach(d => {
      console.log('Amount: ₹' + d.amount.toString());
      console.log('  Active:', d.is_active);
      console.log('  Created:', d.created_at.toISOString());
      console.log('  Last ROI:', d.last_roi_at ? d.last_roi_at.toISOString() : 'Never');
    });
    
    const txs = await prisma.transaction.findMany({ 
      where: { user_id: user.id },
      orderBy: { created_at: 'desc' }
    });
    console.log('\n=== Transaction History ===');
    txs.forEach(t => {
      console.log(`${t.type} - ${t.wallet_type} - ₹${t.amount} - ${t.created_at.toISOString()}`);
    });
    
    // Calculate ROI eligibility
    const now = new Date();
    console.log('\n=== ROI Eligibility Analysis ===');
    deposits.forEach(d => {
      const depositAge = (now - new Date(d.created_at)) / (1000 * 60 * 60);
      const eligible = depositAge >= 24;
      const hoursUntilEligible = eligible ? 0 : (24 - depositAge);
      
      console.log(`Deposit ₹${d.amount}:`);
      console.log(`  Age: ${depositAge.toFixed(1)} hours`);
      console.log(`  ROI Eligible: ${eligible ? '✅ YES' : '❌ NO'}`);
      if (!eligible) {
        console.log(`  Eligible in: ${hoursUntilEligible.toFixed(1)} hours`);
      }
      console.log(`  Daily ROI (1%): ₹${(parseFloat(d.amount) * 0.01).toFixed(2)}`);
    });
    
  } catch (error) {
    console.error('Error:', error.message);
  } finally {
    await prisma.$disconnect();
  }
}

checkCryptoKing();
