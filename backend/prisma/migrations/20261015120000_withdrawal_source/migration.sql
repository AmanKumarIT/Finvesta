-- Where a withdrawal came from (owner decisions, 15 Oct 2026).
--
-- NULL is a member's own request (every existing row). 'ADMIN' is a principal
-- cut made in the admin wallet editor: it is booked as an already-APPROVED
-- principal withdrawal (no UPI, no charge) so it counts in withdrawal
-- reporting, and the admin queue can badge it. Admin-only: member payloads
-- never carry it.
-- IF NOT EXISTS: this folder is not a complete replay of the live database.
ALTER TABLE "Withdrawal" ADD COLUMN IF NOT EXISTS "source" TEXT;
