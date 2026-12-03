-- 3X lifetime payout cap for members registered on/after 2026-09-01 00:00:00 IST
-- (= 2026-08-31 18:30:00 UTC).
--
-- Purely ADDITIVE. Every statement uses IF NOT EXISTS because parts of this
-- schema were applied with `prisma db push` rather than through this migration
-- folder (the FutureStake tables, for one, appear in no migration at all), so
-- the folder is not a complete replay of the live database and this file must
-- be safe to apply against a database that already has some of it.
--
-- Existing rows are left in exactly the legacy state: cap_multiplier and
-- max_eligible NULL, total_received 0, is_capped false. Those defaults are
-- what the earning engines read as "not part of the 3X system", so no
-- historical balance, transaction or ROI figure is recalculated.

-- AlterTable
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "cap_multiplier" DECIMAL(65,30);

-- AlterTable
ALTER TABLE "Deposit" ADD COLUMN IF NOT EXISTS "cap_multiplier" DECIMAL(65,30);
ALTER TABLE "Deposit" ADD COLUMN IF NOT EXISTS "max_eligible" DECIMAL(65,30);
ALTER TABLE "Deposit" ADD COLUMN IF NOT EXISTS "total_received" DECIMAL(65,30) NOT NULL DEFAULT 0;
ALTER TABLE "Deposit" ADD COLUMN IF NOT EXISTS "is_capped" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Deposit" ADD COLUMN IF NOT EXISTS "capped_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE IF NOT EXISTS "CapCredit" (
    "id" TEXT NOT NULL,
    "deposit_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "source_type" TEXT NOT NULL,
    "credit_date" CHAR(10) NOT NULL,
    "amount" DECIMAL(65,30) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CapCredit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "CapCredit_deposit_id_source_type_credit_date_key" ON "CapCredit"("deposit_id", "source_type", "credit_date");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "CapCredit_user_id_idx" ON "CapCredit"("user_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "CapCredit_user_id_credit_date_idx" ON "CapCredit"("user_id", "credit_date");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "CapCredit_credit_date_idx" ON "CapCredit"("credit_date");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "CapCredit_deposit_id_idx" ON "CapCredit"("deposit_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "User_cap_multiplier_idx" ON "User"("cap_multiplier");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Deposit_user_id_is_capped_idx" ON "Deposit"("user_id", "is_capped");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Deposit_is_active_is_capped_last_roi_at_idx" ON "Deposit"("is_active", "is_capped", "last_roi_at");

-- AddForeignKey
DO $$
BEGIN
  ALTER TABLE "CapCredit" ADD CONSTRAINT "CapCredit_deposit_id_fkey" FOREIGN KEY ("deposit_id") REFERENCES "Deposit"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$
BEGIN
  ALTER TABLE "CapCredit" ADD CONSTRAINT "CapCredit_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Backfill the cohort flag for anyone who already registered at/after the
-- cutoff (only possible if this ships after 2026-09-01). Cohort resolution
-- falls back to created_at anyway, so this is an optimization for indexed
-- lookups, not a correctness requirement. It can never touch a legacy member:
-- the predicate is the cutoff instant itself.
UPDATE "User"
   SET "cap_multiplier" = 3
 WHERE "cap_multiplier" IS NULL
   AND "created_at" >= TIMESTAMP '2026-08-31 18:30:00';

-- Same idea for investments: if this migration lands AFTER the cutoff, a
-- post-cutoff member could already hold a deposit created before the stamping
-- code existed, and an unstamped deposit is invisible to the cap. Seed it the
-- way the application would have: ceiling = amount * 3, received = the
-- principal. ROI credited during that gap is not reconstructed here — the
-- verification script reports any such deposit so it can be reconciled
-- deliberately rather than guessed at. Affects zero rows when deployed before
-- 2026-09-01, which is the intended sequence.
UPDATE "Deposit" d
   SET "cap_multiplier" = 3,
       "max_eligible"   = d."amount" * 3,
       "total_received" = GREATEST(d."total_received", d."amount")
  FROM "User" u
 WHERE u."id" = d."user_id"
   AND d."max_eligible" IS NULL
   AND u."created_at" >= TIMESTAMP '2026-08-31 18:30:00';
