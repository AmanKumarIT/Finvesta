-- 3X cycle principal (see Deposit.cycle_amount in schema.prisma).
--
-- cycle_amount is the principal a 3X cycle earns on (daily ROI = rate x
-- cycle_amount, max_eligible = 3 x cycle_amount). It starts equal to amount
-- and only the admin "Recalculate 3X cycle" mode changes it later; amount
-- itself stays "money received" and is never rewritten.
--
-- Additive and idempotent (IF NOT EXISTS, backfill guarded on IS NULL): this
-- folder is not a complete replay of the live database, and a re-run must not
-- overwrite a cycle an admin has already recalculated. LEGACY rows
-- (max_eligible IS NULL) keep a NULL cycle_amount.
ALTER TABLE "Deposit" ADD COLUMN IF NOT EXISTS "cycle_amount" DECIMAL(65,30);
ALTER TABLE "Deposit" ADD COLUMN IF NOT EXISTS "cycle_rebased_at" TIMESTAMP(3);

UPDATE "Deposit"
   SET "cycle_amount" = "amount"
 WHERE "max_eligible" IS NOT NULL
   AND "cycle_amount" IS NULL;
