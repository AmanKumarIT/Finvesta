-- CreateTable
CREATE TABLE "PrincipalBalanceSnapshot" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "snapshot_date" CHAR(10) NOT NULL,
    "principal_balance" DECIMAL(65,30) NOT NULL,
    "total_deposits" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "num_active_deposits" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PrincipalBalanceSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PrincipalBalanceSnapshot_user_id_snapshot_date_key" ON "PrincipalBalanceSnapshot"("user_id", "snapshot_date");

-- CreateIndex
CREATE INDEX "PrincipalBalanceSnapshot_user_id_idx" ON "PrincipalBalanceSnapshot"("user_id");

-- CreateIndex
CREATE INDEX "PrincipalBalanceSnapshot_snapshot_date_idx" ON "PrincipalBalanceSnapshot"("snapshot_date");

-- CreateIndex
CREATE INDEX "PrincipalBalanceSnapshot_created_at_idx" ON "PrincipalBalanceSnapshot"("created_at");

-- AddForeignKey
ALTER TABLE "PrincipalBalanceSnapshot" ADD CONSTRAINT "PrincipalBalanceSnapshot_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
