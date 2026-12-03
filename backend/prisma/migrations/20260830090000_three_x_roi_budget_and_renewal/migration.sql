-- 3X cap, revision 2
--
-- 1. total_received is re-based to count the daily payout stream ONLY. It was
--    previously seeded with the deposit amount, which left just 2X of headroom
--    and finished a top-up on day 200. The 3X is the TOTAL lifetime payout,
--    principal INCLUDED (1X capital + 2X profit), and the whole of it is
--    delivered as daily ROI at 1% of the amount per day over 300 days -- so
--    the seed has to go and the stream has to own the full budget.
--    The capital is therefore never separately withdrawable for this cohort.
-- 2. Adds the renewal gate: an exhausted investment freezes all withdrawals
--    until a later top-up of at least its amount clears it.
--
-- Additive and idempotent. Every statement is scoped to rows with a non-null
-- max_eligible, i.e. deposits belonging to the post-cutoff cohort only, so a
-- legacy member's rows are provably untouched by all of it.

ALTER TABLE "Deposit" ADD COLUMN IF NOT EXISTS "renewed_by_deposit_id" TEXT;
ALTER TABLE "Deposit" ADD COLUMN IF NOT EXISTS "renewed_at" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "Deposit_user_id_is_capped_renewed_by_deposit_id_idx"
    ON "Deposit"("user_id", "is_capped", "renewed_by_deposit_id");

-- Re-base total_received onto the CapCredit ledger, which records ROI and only
-- ROI. Any seeded principal is dropped and every rupee actually credited is
-- preserved exactly, so this is correct whether it runs before the cutoff
-- (zero rows) or after a cohort has already started earning.
UPDATE "Deposit" d
   SET total_received = COALESCE(
         (SELECT SUM(c.amount) FROM "CapCredit" c WHERE c.deposit_id = d.id),
         0
       )
 WHERE d.max_eligible IS NOT NULL;

-- Anything closed only because the old seeding pushed it to its ceiling has
-- budget again and must resume earning.
UPDATE "Deposit"
   SET is_capped = false,
       capped_at = NULL
 WHERE max_eligible IS NOT NULL
   AND is_capped = true
   AND total_received < max_eligible;
