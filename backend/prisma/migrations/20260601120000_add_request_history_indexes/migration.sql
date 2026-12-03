-- Composite indexes for admin request history pagination and analytics.
-- These are additive only and safe to apply during a normal deploy window.

CREATE INDEX "Withdrawal_status_created_at_idx" ON "Withdrawal"("status", "created_at");
CREATE INDEX "Withdrawal_status_processed_at_idx" ON "Withdrawal"("status", "processed_at");
CREATE INDEX "InvestmentPayment_status_created_at_idx" ON "InvestmentPayment"("status", "created_at");
CREATE INDEX "UsdtDeposit_status_created_at_idx" ON "UsdtDeposit"("status", "created_at");
