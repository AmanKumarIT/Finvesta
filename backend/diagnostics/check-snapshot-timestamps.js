#!/usr/bin/env node

require('dotenv').config();
const prisma = require('../src/config/database');

(async () => {
  const snapshots = await prisma.principalBalanceSnapshot.findMany({
    where: { snapshot_date: '2026-04-15' },
    select: { 
      snapshot_date: true, 
      created_at: true 
    },
    take: 10,
    orderBy: { created_at: 'desc' }
  });
  
  console.log('Snapshot timestamps for 2026-04-15:');
  console.log('===================================\n');
  
  for (const snap of snapshots) {
    const createdAt = new Date(snap.created_at);
    console.log(`Snapshot Date: ${snap.snapshot_date}`);
    console.log(`Created At (ISO): ${snap.created_at}`);
    console.log(`Created At (Local): ${createdAt.toLocaleString('en-IN')}`);
    console.log('---');
  }
  
  await prisma.$disconnect();
})();
