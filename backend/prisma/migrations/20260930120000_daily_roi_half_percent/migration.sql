-- Owner decision, 30 Sept: the standard daily ROI drops from 1% to 0.5% for
-- every member on the legacy and 3X engines (Legacy ROI override included).
-- Both engines read this one setting, so this is the whole rate change:
--   legacy principal earns 0.5%/day (its 200-day principal lock is unchanged);
--   each 3X tranche earns 0.5% of its own amount until its 3X budget is paid,
--   i.e. 600 days for a new tranche. Payouts already credited are untouched;
--   existing tranches just release their REMAINING budget at the new rate.
-- Special ROI cycles use their own per-cycle rate and are NOT changed here.
ALTER TABLE "SystemSetting" ALTER COLUMN "daily_roi_percentage" SET DEFAULT 0.5;

UPDATE "SystemSetting" SET "daily_roi_percentage" = 0.5, "updated_at" = CURRENT_TIMESTAMP;
