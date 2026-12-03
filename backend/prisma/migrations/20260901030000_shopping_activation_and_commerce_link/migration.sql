-- ═══════════════════════════════════════════════════════════════════════════
-- Shopping activation gate + TFG-E-commerce integration (additive only)
-- Design: docs/superpowers/specs/2026-09-01-shopping-activation-and-commerce-integration.md
--
-- Adds:
--   * Deposit.funds_received_at        — explicit funding instant (backfilled
--                                        from created_at: best evidence for
--                                        historical rows, documented limitation)
--   * InvestmentPayment.approved_at    — explicit approval instant (backfilled
--                                        from updated_at for approved rows)
--   * EcommerceLink                    — 1:1 TFG ↔ Store account mapping
--   * LinkToken                        — single-use linking tokens (hash only)
--   * CommerceInboxEvent               — immutable signed-event receipts
--   * CommerceOrderProjection          — per-order net qualifying shopping
--   * ActivationEvent                  — append-only activation audit trail
--
-- A migration must never move money. This one touches no balance, no deposit
-- amount, no transaction row, and rewrites nothing: the two UPDATEs only fill
-- brand-new nullable columns from existing evidence. Every statement is
-- replay-safe (IF NOT EXISTS / WHERE ... IS NULL), matching the house rule
-- that parts of the live schema were historically applied with `db push`.
-- ═══════════════════════════════════════════════════════════════════════════

-- ── Deposit.funds_received_at ──
ALTER TABLE "Deposit" ADD COLUMN IF NOT EXISTS "funds_received_at" TIMESTAMP(3);

-- Backfill: created_at is the only funding evidence historical rows carry (on
-- the live approval path the row is created in the same transaction as the
-- approval, so they are the same instant). policy_version is NOT recomputed
-- from this — the stamped decision stays immutable.
UPDATE "Deposit"
SET "funds_received_at" = "created_at"
WHERE "funds_received_at" IS NULL;

-- ── InvestmentPayment.approved_at ──
ALTER TABLE "InvestmentPayment" ADD COLUMN IF NOT EXISTS "approved_at" TIMESTAMP(3);

-- updated_at on an approved row was last touched by the approval write (or a
-- later admin-note edit — accepted, documented imprecision for old rows).
UPDATE "InvestmentPayment"
SET "approved_at" = "updated_at"
WHERE "approved_at" IS NULL AND "status" = 'approved';

-- ── EcommerceLink ──
CREATE TABLE IF NOT EXISTS "EcommerceLink" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "ecom_user_id" TEXT NOT NULL,
    "ecom_firebase_uid" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "linked_via" TEXT NOT NULL DEFAULT 'TOKEN_EXCHANGE',
    "correlation_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMP(3),
    "revoked_by" TEXT,
    "revoke_reason" TEXT,
    CONSTRAINT "EcommerceLink_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "EcommerceLink_user_id_key" ON "EcommerceLink"("user_id");
CREATE UNIQUE INDEX IF NOT EXISTS "EcommerceLink_ecom_user_id_key" ON "EcommerceLink"("ecom_user_id");
CREATE INDEX IF NOT EXISTS "EcommerceLink_status_idx" ON "EcommerceLink"("status");

DO $$ BEGIN
  ALTER TABLE "EcommerceLink"
    ADD CONSTRAINT "EcommerceLink_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ── LinkToken ──
CREATE TABLE IF NOT EXISTS "LinkToken" (
    "id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "correlation_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LinkToken_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "LinkToken_token_hash_key" ON "LinkToken"("token_hash");
CREATE INDEX IF NOT EXISTS "LinkToken_user_id_idx" ON "LinkToken"("user_id");
CREATE INDEX IF NOT EXISTS "LinkToken_expires_at_idx" ON "LinkToken"("expires_at");

DO $$ BEGIN
  ALTER TABLE "LinkToken"
    ADD CONSTRAINT "LinkToken_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ── CommerceInboxEvent ── (deliberately FK-less; see schema comment)
CREATE TABLE IF NOT EXISTS "CommerceInboxEvent" (
    "id" TEXT NOT NULL,
    "producer" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "schema_ver" INTEGER NOT NULL DEFAULT 1,
    "order_id" TEXT NOT NULL,
    "order_seq" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RECEIVED',
    "error" TEXT,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMP(3),
    CONSTRAINT "CommerceInboxEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "CommerceInboxEvent_order_id_idx" ON "CommerceInboxEvent"("order_id");
CREATE INDEX IF NOT EXISTS "CommerceInboxEvent_status_received_at_idx" ON "CommerceInboxEvent"("status", "received_at");

-- ── CommerceOrderProjection ── (deliberately FK-less; see schema comment)
CREATE TABLE IF NOT EXISTS "CommerceOrderProjection" (
    "order_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "ecom_user_id" TEXT NOT NULL,
    "order_seq" INTEGER NOT NULL,
    "net_eligible_paise" INTEGER NOT NULL,
    "order_state" TEXT NOT NULL,
    "channel" TEXT,
    "order_created_at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CommerceOrderProjection_pkey" PRIMARY KEY ("order_id")
);

CREATE INDEX IF NOT EXISTS "CommerceOrderProjection_user_id_idx" ON "CommerceOrderProjection"("user_id");

-- Money-shaped invariant: a projection can never hold a negative qualifying
-- amount. The application never writes one; this makes the database agree.
DO $$ BEGIN
  ALTER TABLE "CommerceOrderProjection"
    ADD CONSTRAINT "CommerceOrderProjection_net_nonnegative"
    CHECK ("net_eligible_paise" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ── ActivationEvent ──
CREATE TABLE IF NOT EXISTS "ActivationEvent" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "reason" TEXT,
    "actor_id" TEXT,
    "correlation_id" TEXT,
    "meta" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ActivationEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ActivationEvent_user_id_kind_created_at_idx" ON "ActivationEvent"("user_id", "kind", "created_at");
CREATE INDEX IF NOT EXISTS "ActivationEvent_user_id_created_at_idx" ON "ActivationEvent"("user_id", "created_at");

DO $$ BEGIN
  ALTER TABLE "ActivationEvent"
    ADD CONSTRAINT "ActivationEvent_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
