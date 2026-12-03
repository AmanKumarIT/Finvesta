-- CreateIndex
CREATE INDEX "Deposit_user_id_is_active_last_roi_at_idx" ON "Deposit"("user_id", "is_active", "last_roi_at");

-- CreateIndex
CREATE INDEX "Transaction_user_id_type_idx" ON "Transaction"("user_id", "type");

-- CreateIndex
CREATE INDEX "Withdrawal_user_id_wallet_type_status_idx" ON "Withdrawal"("user_id", "wallet_type", "status");
