-- AlterTable
ALTER TABLE "User" ADD COLUMN "is_special_roi" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN "special_roi_rate" DECIMAL(65,30) NOT NULL DEFAULT 10;
ALTER TABLE "User" ADD COLUMN "special_roi_duration_days" INTEGER NOT NULL DEFAULT 30;

-- CreateTable
CREATE TABLE "SpecialRoiCycle" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "cycle_number" INTEGER NOT NULL DEFAULT 1,
    "base_amount" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "rate_percent" DECIMAL(65,30) NOT NULL DEFAULT 10,
    "duration_days" INTEGER NOT NULL DEFAULT 30,
    "total_target" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "total_paid" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "days_paid" INTEGER NOT NULL DEFAULT 0,
    "start_date" CHAR(10) NOT NULL,
    "end_date" CHAR(10) NOT NULL,
    "last_roi_date" CHAR(10),
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SpecialRoiCycle_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "User_is_special_roi_idx" ON "User"("is_special_roi");

-- CreateIndex
CREATE INDEX "SpecialRoiCycle_user_id_idx" ON "SpecialRoiCycle"("user_id");

-- CreateIndex
CREATE INDEX "SpecialRoiCycle_status_idx" ON "SpecialRoiCycle"("status");

-- CreateIndex
CREATE INDEX "SpecialRoiCycle_user_id_status_idx" ON "SpecialRoiCycle"("user_id", "status");

-- AddForeignKey
ALTER TABLE "SpecialRoiCycle" ADD CONSTRAINT "SpecialRoiCycle_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
