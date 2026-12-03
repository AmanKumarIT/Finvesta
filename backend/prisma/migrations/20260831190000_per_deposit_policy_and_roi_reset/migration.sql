-- ============================================================================
-- Per-investment 3X policy selection + the one-time ROI balance reset
-- ============================================================================
--
-- Purely ADDITIVE. Every statement uses IF NOT EXISTS / IF EXISTS because parts
-- of this schema were applied with `prisma db push` rather than through this
-- migration folder (the FutureStake tables appear in no migration at all), so
-- the folder is NOT a complete replay of the live database and this file must be
-- safe against a database that already has some of it.
--
-- NOTHING here rewrites a balance, a deposit amount, a transaction or a
-- timestamp. The only UPDATE is a backfill of the new `policy_version` LABEL
-- onto existing rows, derived from data those rows already carry.
--
-- The ROI reset itself is NOT performed here. It is a money event and it lives
-- in RoiResetService, which runs once, in its own audited transaction, and
-- writes the two tables created below. A migration must never move money.

-- ── 1. Per-investment engine tag ───────────────────────────────────────────
ALTER TABLE "Deposit" ADD COLUMN IF NOT EXISTS "policy_version" TEXT;

CREATE INDEX IF NOT EXISTS "Deposit_user_id_policy_version_idx"
    ON "Deposit"("user_id", "policy_version");

-- Backfill the label from what each row already proves about itself.
--
-- `max_eligible IS NOT NULL` is the pre-existing marker for "this deposit has
-- its own 3X budget" — it is what every earning path already keys on — so the
-- new column is derived from it and from nothing else. In particular it is NOT
-- derived from User.created_at: that join is the account-level classification
-- this whole change removes, and using it here would re-import the bug into the
-- backfill.
--
-- Deposits with a ceiling  -> TOPUP_3X_V1
-- Deposits without one     -> LEGACY (pre-cutoff, uncapped, unchanged forever)
--
-- Idempotent: scoped to rows where the label is still NULL.
UPDATE "Deposit"
   SET "policy_version" = CASE
         WHEN "max_eligible" IS NOT NULL THEN 'TOPUP_3X_V1'
         ELSE 'LEGACY'
       END
 WHERE "policy_version" IS NULL;

-- ── 2. ROI reset audit tables ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "RoiResetRun" (
    "id"                   TEXT NOT NULL,
    "run_key"              TEXT NOT NULL,
    "effective_at"         TIMESTAMP(3) NOT NULL,
    "executed_at"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "threshold"            DECIMAL(65,30) NOT NULL,
    "users_scanned"        INTEGER NOT NULL DEFAULT 0,
    "users_reset"          INTEGER NOT NULL DEFAULT 0,
    "total_zeroed"         DECIMAL(65,30) NOT NULL DEFAULT 0,
    "withdrawals_rejected" INTEGER NOT NULL DEFAULT 0,
    "dry_run"              BOOLEAN NOT NULL DEFAULT false,
    "status"               TEXT NOT NULL DEFAULT 'COMPLETED',
    "note"                 TEXT,

    CONSTRAINT "RoiResetRun_pkey" PRIMARY KEY ("id")
);

-- The idempotency guarantee: one COMPLETED run per key, enforced by the
-- database rather than by the application remembering to check.
CREATE UNIQUE INDEX IF NOT EXISTS "RoiResetRun_run_key_key" ON "RoiResetRun"("run_key");
CREATE INDEX IF NOT EXISTS "RoiResetRun_executed_at_idx" ON "RoiResetRun"("executed_at");

CREATE TABLE IF NOT EXISTS "RoiResetEntry" (
    "id"                   TEXT NOT NULL,
    "run_id"               TEXT NOT NULL,
    "user_id"              TEXT NOT NULL,
    "roi_before"           DECIMAL(65,30) NOT NULL,
    "amount_zeroed"        DECIMAL(65,30) NOT NULL,
    "roi_after"            DECIMAL(65,30) NOT NULL DEFAULT 0,
    "pending_roi_amount"   DECIMAL(65,30) NOT NULL DEFAULT 0,
    "withdrawals_rejected" INTEGER NOT NULL DEFAULT 0,
    "created_at"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RoiResetEntry_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "RoiResetEntry_run_id_user_id_key" ON "RoiResetEntry"("run_id", "user_id");
CREATE INDEX IF NOT EXISTS "RoiResetEntry_user_id_idx" ON "RoiResetEntry"("user_id");
CREATE INDEX IF NOT EXISTS "RoiResetEntry_run_id_idx" ON "RoiResetEntry"("run_id");

DO $$
BEGIN
  ALTER TABLE "RoiResetEntry" ADD CONSTRAINT "RoiResetEntry_run_id_fkey"
    FOREIGN KEY ("run_id") REFERENCES "RoiResetRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "RoiResetEntry" ADD CONSTRAINT "RoiResetEntry_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- An audit row may never claim more was removed than was there, and may never
-- record a negative amount. Cheap, and it makes a corrupted audit impossible
-- rather than merely unlikely.
DO $$
BEGIN
  ALTER TABLE "RoiResetEntry" ADD CONSTRAINT "RoiResetEntry_amount_sane"
    CHECK ("amount_zeroed" >= 0 AND "roi_before" >= 0 AND "amount_zeroed" <= "roi_before");
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
