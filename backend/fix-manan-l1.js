const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');
const p = new PrismaClient();

async function main() {
  const u = await p.user.findFirst({ where: { full_name: { contains: 'Manan', mode: 'insensitive' } } });
  const w = await p.wallet.findUnique({ where: { user_id: u.id } });
  console.log('Before: referral_balance =', w.referral_balance.toString());

  await p.$transaction(async (tx) => {
    await tx.wallet.update({
      where: { user_id: u.id },
      data: { referral_balance: { increment: new Decimal(25) } },
    });
    await tx.transaction.create({
      data: {
        user_id: u.id,
        wallet_type: 'REFERRAL',
        type: 'L1_COMMISSION',
        amount: new Decimal(25),
        description: 'L1 commission for Nandan ROI 15-Mar (backfill fix)',
      },
    });
  });

  const w2 = await p.wallet.findUnique({ where: { user_id: u.id } });
  console.log('After: referral_balance =', w2.referral_balance.toString());
}

main().catch(console.error).finally(() => p.$disconnect());
