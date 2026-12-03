const cron = require('node-cron');
const roiService = require('../services/ROIService');
const specialRoiService = require('../services/SpecialRoiService');
const config = require('../config/app');

let isROIProcessing = false; // Prevent parallel execution

function startCronJobs() {
  // Daily payout cron - runs at 12:01 AM IST. Credits standard ROI, then
  // Special ROI for the members flagged into that programme.
  const roiTask = cron.schedule(config.roiCronSchedule, async () => {
    // Prevent duplicate/parallel execution
    if (isROIProcessing) {
      console.log('[CRON] ⚠️ ROI already processing, skipping this cycle');
      return;
    }

    isROIProcessing = true;
    console.log('[CRON] Starting scheduled ROI distribution...');
    
    try {
      // 1. Run daily ROI distribution (also triggers referral commissions).
      //    With continuation: if the run-level deadline stops a pass before
      //    every member is started, the leftover members get further passes
      //    instead of silently losing the day (see ROIService).
      const roiResult = await roiService.runDailyROIWithContinuation();
      if (roiResult.skipped) {
        console.log(`[CRON] ROI skipped: ${roiResult.reason}`);
      } else {
        // Use the real field names returned by runDailyROI. Previously this
        // logged `roiResult.processed` (undefined — the field is
        // `usersProcessed`), so the cron summary always showed
        // "processed: undefined".
        console.log('[CRON] ROI completed:', {
          processed: roiResult.usersProcessed,
          skipped: roiResult.usersSkipped,
          inactive: roiResult.usersInactive,
          // Members whose every investment has paid out its full 3X. Surfaced
          // separately so a falling daily payout reads as the cap working, not
          // as users silently dropping out of the run.
          capped: roiResult.usersCapped,
          neverStarted: roiResult.usersAbortedBeforeStart,
          passes: roiResult.totalPasses || 1,
          errors: roiResult.errors,
          totalDistributed: roiResult.totalDistributed,
        });
      }

      // 2. Run the Special ROI program (bounded 10%/30-day cycles). Runs AFTER
      //    the standard ROI so the standard run can skip special users first.
      const specialResult = await specialRoiService.runDailyCycle();
      if (specialResult.skipped) {
        console.log(`[CRON] Special ROI skipped: ${specialResult.reason}`);
      } else {
        console.log('[CRON] Special ROI completed:', {
          started: specialResult.cycles_started,
          credited: specialResult.cycles_credited,
          completed: specialResult.cycles_completed,
          errors: specialResult.errors,
          totalDistributed: specialResult.total_distributed,
        });
      }

    } catch (error) {
      console.error('[CRON] Critical error:', error.message);
    } finally {
      isROIProcessing = false;
    }
  });

  console.log(`[CRON] Jobs initialized. ROI schedule: ${config.roiCronSchedule}`);
  return [roiTask];
}

module.exports = startCronJobs;
