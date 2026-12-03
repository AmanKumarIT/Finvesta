-- Optional reason an admin gives when rejecting a withdrawal, shown to the
-- member in their withdrawal history so "Rejected" is not left unexplained.
-- NULL for every existing row and for rejections made without a reason.
-- IF NOT EXISTS: this folder is not a complete replay of the live database.
ALTER TABLE "Withdrawal" ADD COLUMN IF NOT EXISTS "reject_reason" TEXT;
