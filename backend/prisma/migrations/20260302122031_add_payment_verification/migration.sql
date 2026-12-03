-- CreateTable
CREATE TABLE "InvestmentPayment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "amount_entered" DECIMAL NOT NULL,
    "amount_credited" DECIMAL,
    "screenshot_url" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "admin_note" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "InvestmentPayment_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PaymentSetting" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT DEFAULT 1,
    "upi_id" TEXT NOT NULL DEFAULT '',
    "qr_image_url" TEXT NOT NULL DEFAULT '',
    "account_holder" TEXT NOT NULL DEFAULT '',
    "bank_name" TEXT NOT NULL DEFAULT '',
    "bank_branch" TEXT NOT NULL DEFAULT '',
    "ifsc_code" TEXT NOT NULL DEFAULT '',
    "account_number" TEXT NOT NULL DEFAULT '',
    "updated_at" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "InvestmentPayment_user_id_idx" ON "InvestmentPayment"("user_id");

-- CreateIndex
CREATE INDEX "InvestmentPayment_status_idx" ON "InvestmentPayment"("status");
