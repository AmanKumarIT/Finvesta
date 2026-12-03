-- CreateTable
CREATE TABLE "email_events" (
    "id" TEXT NOT NULL,
    "email_id" TEXT,
    "event_type" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "subject" TEXT,
    "reference_id" TEXT,
    "bounce_type" TEXT,
    "reason" TEXT,
    "raw" JSONB,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "email_events_recipient_idx" ON "email_events"("recipient");

-- CreateIndex
CREATE INDEX "email_events_event_type_idx" ON "email_events"("event_type");

-- CreateIndex
CREATE INDEX "email_events_reference_id_idx" ON "email_events"("reference_id");

-- CreateIndex
CREATE INDEX "email_events_email_id_idx" ON "email_events"("email_id");

-- CreateIndex
CREATE INDEX "email_events_created_at_idx" ON "email_events"("created_at");
