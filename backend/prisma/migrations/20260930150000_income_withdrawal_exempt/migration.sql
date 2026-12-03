-- Admin per-member exemption from the Future Nova ₹10,000 top-up gate on
-- income withdrawals. Defaults false for every existing member; set only via
-- POST /admin/users/:userId/withdrawal-exemption (audited on ActivationEvent
-- as INCOME_EXEMPT_ON / INCOME_EXEMPT_OFF). IF NOT EXISTS: this folder is not
-- a complete replay of the live database.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "income_withdrawal_exempt" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS "User_income_withdrawal_exempt_idx" ON "User"("income_withdrawal_exempt");
