require('dotenv').config();
const p = require('../src/config/database');
(async () => {
  const j = require('./reversal-plan-v2.json');
  const users = [...new Set(j.simulationMismatch.map((m) => m.user_id))];
  const rows = await p.transaction.groupBy({
    by: ['type', 'wallet_type'],
    where: { user_id: { in: users } },
    _count: { _all: true },
  });
  console.log(rows);
  await p.$disconnect();
})();
