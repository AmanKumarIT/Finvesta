-- CreateTable
CREATE TABLE "Promotion" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "image_url" TEXT NOT NULL,
    "link_url" TEXT,
    "cta_text" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "starts_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ends_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Promotion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PromotionView" (
    "user_id" TEXT NOT NULL,
    "promotion_id" TEXT NOT NULL,
    "last_seen_date" CHAR(10) NOT NULL,
    "hidden_forever" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PromotionView_pkey" PRIMARY KEY ("user_id","promotion_id")
);

-- CreateIndex
CREATE INDEX "Promotion_is_active_priority_idx" ON "Promotion"("is_active", "priority");

-- CreateIndex
CREATE INDEX "Promotion_starts_at_idx" ON "Promotion"("starts_at");

-- CreateIndex
CREATE INDEX "Promotion_ends_at_idx" ON "Promotion"("ends_at");

-- CreateIndex
CREATE INDEX "PromotionView_promotion_id_idx" ON "PromotionView"("promotion_id");

-- CreateIndex
CREATE INDEX "PromotionView_user_id_hidden_forever_idx" ON "PromotionView"("user_id", "hidden_forever");

-- AddForeignKey
ALTER TABLE "PromotionView" ADD CONSTRAINT "PromotionView_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PromotionView" ADD CONSTRAINT "PromotionView_promotion_id_fkey" FOREIGN KEY ("promotion_id") REFERENCES "Promotion"("id") ON DELETE CASCADE ON UPDATE CASCADE;
