-- ═══════════════════════════════════════════════════════════════════════════
-- Manual shopping-bill activation + Future Stake retirement + restore guard
--
-- Adds:
--   * ShoppingBill                     — member uploads a bill, admin approves;
--                                        approval is now the ONLY thing that
--                                        activates an account.
--
-- Alters:
--   * FutureStake.user_id FK           — RESTRICT → CASCADE, so admin user
--                                        deletion keeps working now that the
--                                        application no longer knows the table.
--
-- Guards:
--   * Transaction                      — a partial UNIQUE index making the ROI
--                                        restore impossible to run twice.
--
-- A migration must never move money. This one creates one empty table, swaps a
-- foreign-key action, and adds an index. No balance, deposit, transaction or
-- wallet row is read or written. Every statement is replay-safe (IF NOT EXISTS
-- / IF EXISTS / a catalogue check), matching the house rule that parts of the
-- live schema were historically applied with `db push`.
-- ═══════════════════════════════════════════════════════════════════════════

-- ── ShoppingBill ──
-- Two amounts on purpose: `claimed_amount` is what the member typed and is
-- never trusted; `verified_amount` is what an admin read off the bill and is
-- the only figure activation or the sponsor's 10% is computed from. It stays
-- NULL until someone has actually looked at the document.
CREATE TABLE IF NOT EXISTS "ShoppingBill" (
    "id"              TEXT         NOT NULL,
    "user_id"         TEXT         NOT NULL,
    "bill_url"        TEXT         NOT NULL,
    "bill_number"     TEXT,
    "shop_name"       TEXT,
    "bill_date"       TIMESTAMP(3),
    "claimed_amount"  DECIMAL(65,30) NOT NULL,
    "verified_amount" DECIMAL(65,30),
    "status"          TEXT         NOT NULL DEFAULT 'PENDING',
    "admin_note"      TEXT,
    "reviewed_by"     TEXT,
    "reviewed_at"     TIMESTAMP(3),
    "correlation_id"  TEXT,
    "created_at"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShoppingBill_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ShoppingBill_user_id_idx"           ON "ShoppingBill"("user_id");
CREATE INDEX IF NOT EXISTS "ShoppingBill_status_idx"            ON "ShoppingBill"("status");
CREATE INDEX IF NOT EXISTS "ShoppingBill_status_created_at_idx" ON "ShoppingBill"("status", "created_at");
CREATE INDEX IF NOT EXISTS "ShoppingBill_user_id_status_idx"    ON "ShoppingBill"("user_id", "status");

-- A deleted member takes their bills with them: the bill is evidence about that
-- member and has no meaning without them. Matches ActivationEvent / EcommerceLink.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'ShoppingBill_user_id_fkey'
    ) THEN
        ALTER TABLE "ShoppingBill"
            ADD CONSTRAINT "ShoppingBill_user_id_fkey"
            FOREIGN KEY ("user_id") REFERENCES "User"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- Amounts are money and money is never negative. A bill claiming or verifying a
-- negative figure is a bug, not a business case, and the database should say so
-- rather than let it reach a wallet.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'ShoppingBill_amounts_sane'
    ) THEN
        ALTER TABLE "ShoppingBill"
            ADD CONSTRAINT "ShoppingBill_amounts_sane"
            CHECK ("claimed_amount" >= 0 AND ("verified_amount" IS NULL OR "verified_amount" >= 0));
    END IF;
END $$;

-- ── Future Stake retirement: keep the data, release the application ──
-- The FutureStake / FutureStakeRun tables and Wallet.future_stake_balance are
-- deliberately NOT dropped — they are the historical record of what the retired
-- programme paid, and `prisma migrate deploy` never drops what a schema stops
-- mentioning.
--
-- But the models are gone from schema.prisma, so AdminService can no longer run
-- `futureStake.deleteMany` before deleting a user, and the original FK was
-- RESTRICT (Prisma's default). Left alone, deleting any member who ever earned a
-- stake would fail on a table the application cannot even see. Swapping the
-- action to CASCADE hands that cleanup to the database.
--
-- Wrapped in a catalogue check because these tables were created with `db push`
-- and appear in NO migration: a database rebuilt from this folder alone does not
-- have them, and that is a valid state, not an error.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = 'FutureStake') THEN
        ALTER TABLE "FutureStake" DROP CONSTRAINT IF EXISTS "FutureStake_user_id_fkey";
        ALTER TABLE "FutureStake"
            ADD CONSTRAINT "FutureStake_user_id_fkey"
            FOREIGN KEY ("user_id") REFERENCES "User"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- ── Restore idempotency, enforced by the database ──
-- diagnostics/restore-roi-under-threshold.js re-credits members the one-time ROI
-- reset should never have touched, guarding itself with NOT EXISTS on
-- (type, reference_id). A NOT EXISTS guard loses to a second concurrent
-- invocation — and on a payout script "run it twice by mistake" pays twice.
--
-- This partial unique index turns that into a database error instead. It is
-- partial, so it costs nothing for the other transaction types and does not
-- constrain any historical row.
--
-- Not CONCURRENTLY: Prisma runs each migration inside a transaction, which
-- forbids it. The predicate matches no rows before the restore runs, so the
-- build is cheap.
CREATE UNIQUE INDEX IF NOT EXISTS "Transaction_roi_reset_reversal_once"
    ON "Transaction"("reference_id")
    WHERE "type" = 'ROI_RESET_REVERSAL';
