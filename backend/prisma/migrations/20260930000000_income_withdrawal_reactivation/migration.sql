-- Future Nova merger: income (ROI + referral) withdrawals pause for every
-- member until they make a new ₹10,000 top-up. The default is evaluated when
-- the migration runs, so the cutover is the deploy instant (UTC, matching how
-- Prisma stores timestamps). IF NOT EXISTS keeps the original cutover on a
-- re-run. No ROI rate is changed here.
ALTER TABLE "SystemSetting"
  ADD COLUMN IF NOT EXISTS "withdrawal_reactivation_at" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC');
