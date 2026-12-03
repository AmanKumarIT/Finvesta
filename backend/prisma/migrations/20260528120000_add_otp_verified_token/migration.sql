-- Add persistent withdrawal authorization token to OTP record.
-- Previously stored in an in-process Map; that broke when the server moved
-- to cluster mode because /verify-otp and POST /api/withdrawals can be
-- handled by different workers.

ALTER TABLE "otps" ADD COLUMN "verified_token_hash" TEXT;
ALTER TABLE "otps" ADD COLUMN "verified_token_expires_at" TIMESTAMP(3);

CREATE INDEX "otps_verified_token_hash_idx" ON "otps"("verified_token_hash");
