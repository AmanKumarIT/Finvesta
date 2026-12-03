-- Additive performance indexes. Purely CREATE INDEX statements; no
-- DROP / ALTER / type changes. Safe to apply during low-traffic window.
-- For very large tables consider applying CONCURRENTLY out-of-band.

-- CreateIndex: Transaction(user_id, type, created_at)
-- Powers user earnings graph queries:
--   WHERE user_id=? AND type IN (...) ORDER BY created_at
CREATE INDEX "Transaction_user_id_type_created_at_idx" ON "Transaction"("user_id", "type", "created_at");

-- CreateIndex: Transaction(type, created_at)
-- Powers admin global graphs:
--   WHERE type IN (...) AND created_at >= ? ORDER BY created_at
CREATE INDEX "Transaction_type_created_at_idx" ON "Transaction"("type", "created_at");

-- CreateIndex: Deposit(is_active, lock_end)
-- Powers ROI/unlock cron filters:
--   WHERE is_active = true AND lock_end < now()
CREATE INDEX "Deposit_is_active_lock_end_idx" ON "Deposit"("is_active", "lock_end");
