-- CreateTable
CREATE TABLE "TeamTurnoverRank" (
    "user_id" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "self_deposit" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "team_deposit" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "total_turnover" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "team_size" INTEGER NOT NULL DEFAULT 0,
    "direct_count" INTEGER NOT NULL DEFAULT 0,
    "computed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TeamTurnoverRank_pkey" PRIMARY KEY ("user_id")
);

-- CreateIndex
CREATE INDEX "TeamTurnoverRank_rank_idx" ON "TeamTurnoverRank"("rank");

-- CreateIndex
CREATE INDEX "TeamTurnoverRank_total_turnover_idx" ON "TeamTurnoverRank"("total_turnover");

-- AddForeignKey
ALTER TABLE "TeamTurnoverRank" ADD CONSTRAINT "TeamTurnoverRank_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
