-- AlterTable
ALTER TABLE "PaymentSetting" ADD COLUMN "usdt_bep20_address" TEXT NOT NULL DEFAULT '';

-- CreateTable
CREATE TABLE "UsdtDeposit" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "usdt_amount" DECIMAL(65,30) NOT NULL,
    "tx_hash" TEXT NOT NULL,
    "amount_credited" DECIMAL(65,30),
    "status" TEXT NOT NULL DEFAULT 'pending',
    "admin_note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UsdtDeposit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UsdtDeposit_user_id_idx" ON "UsdtDeposit"("user_id");

-- CreateIndex
CREATE INDEX "UsdtDeposit_status_idx" ON "UsdtDeposit"("status");

-- CreateIndex
CREATE INDEX "UsdtDeposit_created_at_idx" ON "UsdtDeposit"("created_at");

-- AddForeignKey
ALTER TABLE "UsdtDeposit" ADD CONSTRAINT "UsdtDeposit_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
