-- ============================================================================
-- Legacy ROI override (admin-only, per user, forward-only)
-- ============================================================================
--
-- Purely ADDITIVE. Uses IF NOT EXISTS for the same reason every migration in
-- this folder does: parts of this schema were applied with `prisma db push`
-- rather than through this folder, so it is not a complete replay of the live
-- database and this file must be safe against one that already has some of it.
--
-- This is NOT the account-level cohort flag capPolicy.js warns against
-- reviving (see the migration in 20260831190000_per_deposit_policy_and_roi_
-- reset and the comment on User.cap_multiplier). That flag was inferred
-- silently from registration date and applied automatically to every future
-- deposit. This one defaults to false for every existing row, is set only
-- through an explicit admin action (CapService.setLegacyRoiOverride), is
-- audited on ActivationEvent (LEGACY_ROI_ON/LEGACY_ROI_OFF), and only affects
-- deposits created AFTER it is granted — CapService.depositCapFields reads it
-- as a layer on top of capPolicy's per-investment date rule, which this
-- migration does not touch.

-- AlterTable
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "legacy_roi_override" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "User_legacy_roi_override_idx" ON "User"("legacy_roi_override");
