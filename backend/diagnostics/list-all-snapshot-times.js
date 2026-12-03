#!/usr/bin/env node

require('dotenv').config();
const prisma = require('../src/config/database');

(async () => {
  // Get all snapshot creation times for April 14-15
  const snapshots = await prisma.principalBalanceSnapshot.findMany({
    where: {
      snapshot_date: { in: ['2026-04-14', '2026-04-15'] },
    },
    select: {
      snapshot_date: true,
      created_at: true,
    },
    distinct: ['created_at'],
  });

  console.log('All unique snapshot creation times:\n');
  
  const uniqueTimes = new Set();
  for (const snap of snapshots) {
    const key = snap.created_at.toLocaleString('en-IN');
    uniqueTimes.add(key);
  }
  
  Array.from(uniqueTimes).sort().forEach(time => {
    console.log(`✓ ${time}`);
  });

  await prisma.$disconnect();
})();
