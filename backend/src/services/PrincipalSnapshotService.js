const prisma = require('../config/database');
const { Decimal } = require('@prisma/client/runtime/library');

// Number of upserts fired concurrently per batch. Kept small on purpose:
// the snapshot job runs on the cron-leader worker whose Prisma pool is bounded
// (see config/database.js). A large fan-out here was a contributing cause of
// the "too many clients already" incident — 50 simultaneous upserts could
// exhaust the pool while HTTP traffic also needed connections. 10 stays well
// within the leader's connection budget.
const SNAPSHOT_BATCH_SIZE = 10;

class PrincipalSnapshotService {
  constructor() {
    this.isRunning = false;
  }

  // Get IST midnight as UTC Date (18:30 UTC = 00:00 IST)
  getISTMidnightUTC(forDate) {
    const d = forDate ? new Date(forDate) : new Date();
    // Shift to IST context, floor to IST midnight, shift back
    const istMs = d.getTime() + 5.5 * 60 * 60 * 1000;
    const istMidnight = new Date(istMs);
    istMidnight.setUTCHours(0, 0, 0, 0);
    return new Date(istMidnight.getTime() - 5.5 * 60 * 60 * 1000);
  }

  // Get a YYYY-MM-DD date string expressed in IST
  getISTDateString(date) {
    const d = date || new Date();
    const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
    return ist.toISOString().split('T')[0];
  }

  // Get tomorrow's IST date string (used for snapshots taken before midnight)
  getTomorrowString() {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    return this.getISTDateString(tomorrow);
  }

  /**
   * Take snapshots of principal balances for all users.
   * Called at 11:59 PM IST to capture balances before ROI runs at 12:01 AM.
   * Processes in parallel batches for scalability.
   */
  async takeSnapshotForNextDay() {
    if (this.isRunning) {
      console.log('[SNAPSHOT] Already running, skipping...');
      return { skipped: true, reason: 'already_running' };
    }

    this.isRunning = true;
    const now = new Date();
    const snapshotDate = this.getTomorrowString();
    const runId = now.toISOString();

    try {
      // Get all users with active wallets
      const users = await prisma.user.findMany({
        where: { wallet: { isNot: null } },
        include: {
          wallet: true,
          deposits: {
            where: { is_active: true },
          },
        },
      });

      let created = 0;
      let errors = 0;
      const failedUsers = [];

      console.log(`[SNAPSHOT] Starting snapshot run for date ${snapshotDate}. Found ${users.length} users.`);

      // Process in parallel batches for speed
      for (let i = 0; i < users.length; i += SNAPSHOT_BATCH_SIZE) {
        const batch = users.slice(i, i + SNAPSHOT_BATCH_SIZE);

        const results = await Promise.allSettled(
          batch.map(async (user) => {
            const wallet = user.wallet;
            const activeDeposits = user.deposits;

            const totalDeposits = activeDeposits.reduce(
              (sum, dep) => sum.add(new Decimal(dep.amount)),
              new Decimal(0)
            );

            const principalBalance = new Decimal(wallet?.principal_balance || 0);

            await prisma.principalBalanceSnapshot.upsert({
              where: {
                user_id_snapshot_date: {
                  user_id: user.id,
                  snapshot_date: snapshotDate,
                },
              },
              create: {
                user_id: user.id,
                snapshot_date: snapshotDate,
                principal_balance: principalBalance,
                total_deposits: totalDeposits,
                num_active_deposits: activeDeposits.length,
              },
              update: {
                principal_balance: principalBalance,
                total_deposits: totalDeposits,
                num_active_deposits: activeDeposits.length,
              },
            });

            return user.id;
          })
        );

        for (const r of results) {
          if (r.status === 'fulfilled') {
            created++;
          } else {
            errors++;
            failedUsers.push({ error: r.reason?.message });
          }
        }
      }

      const result = {
        success: true,
        runId,
        snapshotDate,
        created,
        errors,
        failedUsers,
        usersProcessed: users.length,
        timestamp: now,
      };

      console.log(`[SNAPSHOT] Run complete:`, JSON.stringify(result, null, 2));
      return result;
    } catch (error) {
      console.error('[SNAPSHOT] Critical error:', error);
      return {
        success: false,
        error: error.message,
      };
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Take snapshots for a specific date. Called by ROI service right before
   * processing to guarantee snapshots exist.
   */
  async takeSnapshotForDate(snapshotDate) {
    const users = await prisma.user.findMany({
      where: { wallet: { isNot: null } },
      include: {
        wallet: true,
        deposits: { where: { is_active: true } },
      },
    });

    let created = 0;

    for (let i = 0; i < users.length; i += SNAPSHOT_BATCH_SIZE) {
      const batch = users.slice(i, i + SNAPSHOT_BATCH_SIZE);
      await Promise.allSettled(
        batch.map(async (user) => {
          const principalBalance = new Decimal(user.wallet?.principal_balance || 0);
          const totalDeposits = user.deposits.reduce(
            (sum, dep) => sum.add(new Decimal(dep.amount)),
            new Decimal(0)
          );

          await prisma.principalBalanceSnapshot.upsert({
            where: {
              user_id_snapshot_date: { user_id: user.id, snapshot_date: snapshotDate },
            },
            create: {
              user_id: user.id,
              snapshot_date: snapshotDate,
              principal_balance: principalBalance,
              total_deposits: totalDeposits,
              num_active_deposits: user.deposits.length,
            },
            update: {
              principal_balance: principalBalance,
              total_deposits: totalDeposits,
              num_active_deposits: user.deposits.length,
            },
          });

          created++;
        })
      );
    }

    return { created, snapshotDate };
  }

  /**
   * Get snapshot for a specific user and date
   */
  async getSnapshot(userId, snapshotDate) {
    return prisma.principalBalanceSnapshot.findUnique({
      where: {
        user_id_snapshot_date: {
          user_id: userId,
          snapshot_date: snapshotDate,
        },
      },
    });
  }

  /**
   * Get the most recent snapshot for a user before or on a given date
   */
  async getLatestSnapshotBefore(userId, beforeDate) {
    return prisma.principalBalanceSnapshot.findFirst({
      where: {
        user_id: userId,
        snapshot_date: { lte: beforeDate },
      },
      orderBy: { snapshot_date: 'desc' },
    });
  }

  /**
   * Clean up old snapshots (keep last 90 days)
   */
  async cleanupOldSnapshots(daysToKeep = 90) {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);
    const cutoffString = this.getISTDateString(cutoffDate);

    const result = await prisma.principalBalanceSnapshot.deleteMany({
      where: {
        snapshot_date: { lt: cutoffString },
      },
    });

    console.log(`[SNAPSHOT] Cleanup: Deleted ${result.count} old snapshots before ${cutoffString}`);
    return result;
  }
}

module.exports = new PrincipalSnapshotService();
