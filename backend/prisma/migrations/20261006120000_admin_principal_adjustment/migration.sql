-- Signed running total of principal an admin added or removed through the
-- wallet editor without a matching Deposit (see Wallet.admin_principal_adjustment
-- in schema.prisma). Defaults 0 for every existing wallet: earlier edits are not
-- reconstructed. IF NOT EXISTS: this folder is not a complete replay of the
-- live database.
ALTER TABLE "Wallet" ADD COLUMN IF NOT EXISTS "admin_principal_adjustment" DECIMAL NOT NULL DEFAULT 0;
