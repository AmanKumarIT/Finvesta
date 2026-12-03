-- ═══════════════════════════════════════════════════════════════════════════
-- Carry already-ACTIVE members across the activation change
--
-- THE PROBLEM THIS SOLVES. Activation moved from
--     SUM(CommerceOrderProjection.net_eligible_paise) >= 200000  (Store orders)
-- to
--     SUM(ShoppingBill.verified_amount) >= 2000                  (approved bills)
--
-- The ShoppingBill table ships EMPTY. So without this migration, every member
-- who was already ACTIVE under the Store gate — which was live in production
-- from 2026-09-01 — recomputes to inactive the moment the new code deploys:
--
--   * their withdrawals close (assertWithdrawalAllowed),
--   * their sponsor's 5% direct bonus and L1–L11 level income stop
--     (isMemberActivated returns false at all five commission doors),
--   * and the UI lies about why: `everActivated` is true for them, so the
--     status computes to SUSPENDED_BILL_REVOKED and the member is told "an
--     approved bill was withdrawn" when they never had a bill at all.
--
-- All of it silent, and with no bulk tool to undo it member by member.
--
-- WHY OVERRIDE_ON RATHER THAN A SYNTHETIC BILL. A fabricated APPROVED
-- ShoppingBill would be a document that does not exist, with a bill_url
-- pointing at nothing — evidence invented by a migration. OVERRIDE_ON is the
-- system's existing, audited way of saying "this member is active for a reason
-- other than a bill", it is append-only, it carries its own reason text, and an
-- admin can lift it with OVERRIDE_OFF. The member reads as ACTIVE_OVERRIDE,
-- which is exactly what they are.
--
-- WHO IS INCLUDED. Precisely the members the OLD rule called active:
--   gated (registered at/after the cutoff, not an admin)
--   AND an ACTIVE EcommerceLink
--   AND >= 200,000 paise of net eligible shopping
--   AND not currently under a reconciliation hold
-- and who have no approved bill and no existing override to make this
-- redundant.
--
-- Members who linked but never reached ₹2,000 were inactive before and stay
-- inactive: nothing owed to them, nothing changes.
--
-- REPLAY-SAFE. The NOT EXISTS on OVERRIDE_ON means a second run inserts
-- nothing. Moves no money, writes no wallet, touches no existing row.
-- ═══════════════════════════════════════════════════════════════════════════

DO $$
BEGIN
    -- These tables came from migration 20260901030000. Guarded anyway so this
    -- file is safe to apply to any database, in any order.
    IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = 'EcommerceLink')
       OR NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = 'CommerceOrderProjection')
    THEN
        RAISE NOTICE 'Commerce tables absent - no Store-activated members to carry across.';
        RETURN;
    END IF;

    INSERT INTO "ActivationEvent" (id, user_id, kind, reason, actor_id, correlation_id, meta, created_at)
    SELECT
        gen_random_uuid()::text,
        u.id,
        'OVERRIDE_ON',
        'Carried across 2026-09-02: this account was already active under the retired '
          || 'Store-order rule. Activation now comes from an admin-approved shopping bill, '
          || 'and this member has none — without this they would have been deactivated by '
          || 'the change alone.',
        NULL,
        'MIGRATION_20260902130000',
        jsonb_build_object(
            'migrated_from', 'store_order_activation',
            'net_eligible_paise', p.net
        ),
        now()
    FROM "User" u
    JOIN "EcommerceLink" l
      ON l.user_id = u.id AND l.status = 'ACTIVE'
    JOIN (
        SELECT user_id, SUM(net_eligible_paise) AS net
        FROM "CommerceOrderProjection"
        GROUP BY user_id
    ) p ON p.user_id = u.id
    WHERE u.role <> 'admin'
      -- The gate's registration cutoff: 2026-09-01 00:00 IST.
      AND u.created_at >= TIMESTAMP '2026-08-31 18:30:00'
      AND p.net >= 200000
      -- Already satisfied under the new rule; nothing to carry.
      AND NOT EXISTS (
          SELECT 1 FROM "ShoppingBill" b
          WHERE b.user_id = u.id AND b.status = 'APPROVED'
      )
      -- Replay guard, and never override an override an admin already set.
      AND NOT EXISTS (
          SELECT 1 FROM "ActivationEvent" e
          WHERE e.user_id = u.id AND e.kind = 'OVERRIDE_ON'
      )
      -- A member under reconciliation hold was NOT active before this change
      -- either, and a hold must not be lifted by a migration.
      AND COALESCE((
          SELECT e.kind FROM "ActivationEvent" e
          WHERE e.user_id = u.id AND e.kind IN ('HOLD_ON', 'HOLD_OFF')
          ORDER BY e.created_at DESC
          LIMIT 1
      ), 'HOLD_OFF') <> 'HOLD_ON';

    RAISE NOTICE 'Carried % previously Store-activated member(s) across to an override.', (
        SELECT COUNT(*) FROM "ActivationEvent"
        WHERE correlation_id = 'MIGRATION_20260902130000'
    );
END $$;
