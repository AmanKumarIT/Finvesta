const cron = require('node-cron');
const principalSnapshotService = require('../services/PrincipalSnapshotService');
const config = require('../config/app');

let isSnapshotProcessing = false; // Prevent parallel execution

function startSnapshotCronJobs() {
  // Daily Principal Balance Snapshot cron - runs at 11:30 PM IST
  // Schedule: '0 18 * * *' = 18:00 UTC = 23:30 (11:30 PM) IST
  // Runs 31 minutes before ROI (12:01 AM) to ensure snapshots complete in time
  const snapshotSchedule = process.env.SNAPSHOT_CRON_SCHEDULE || '0 18 * * *';

  const snapshotTask = cron.schedule(snapshotSchedule, async () => {
    // Prevent duplicate/parallel execution
    if (isSnapshotProcessing) {
      console.log('[SNAPSHOT CRON] ⚠️ Snapshot already processing, skipping this cycle');
      return;
    }

    isSnapshotProcessing = true;
    console.log('[SNAPSHOT CRON] Starting scheduled principal balance snapshot...');

    try {
      const result = await principalSnapshotService.takeSnapshotForNextDay();

      if (result.skipped) {
        console.log(`[SNAPSHOT CRON] Snapshot skipped: ${result.reason}`);
      } else if (result.success) {
        console.log('[SNAPSHOT CRON] Snapshot completed:', {
          created: result.created,
          errors: result.errors,
          snapshotDate: result.snapshotDate,
        });
      } else {
        console.error('[SNAPSHOT CRON] Snapshot failed:', result.error);
      }
    } catch (error) {
      console.error('[SNAPSHOT CRON] Critical error:', error.message);
    } finally {
      isSnapshotProcessing = false;
    }
  });

  // Cleanup old snapshots (runs at 1:00 AM IST daily)
  // Schedule: '0 19 * * *' = 19:00 UTC = 00:30 (12:30 AM) IST
  const cleanupSchedule = '0 20 * * *'; // 1:00 AM IST for safety

  const cleanupTask = cron.schedule(cleanupSchedule, async () => {
    console.log('[SNAPSHOT CLEANUP] Starting cleanup of old snapshots...');
    try {
      await principalSnapshotService.cleanupOldSnapshots(90); // Keep 90 days
      console.log('[SNAPSHOT CLEANUP] Cleanup completed');
    } catch (error) {
      console.error('[SNAPSHOT CLEANUP] Error:', error.message);
    }
  });

  console.log(
    `[SNAPSHOT CRON] Jobs initialized. Snapshot schedule: ${snapshotSchedule} (11:30 PM IST), Cleanup: ${cleanupSchedule} (1:30 AM IST)`
  );

  return [snapshotTask, cleanupTask];
}

module.exports = startSnapshotCronJobs;
