ALTER TABLE "Notification" ADD COLUMN "cycle" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Notification" ADD COLUMN "replayOfId" TEXT;

CREATE TABLE "DeliveryAttempt" (
  "id" TEXT NOT NULL,
  "notificationId" TEXT NOT NULL,
  "cycle" INTEGER NOT NULL DEFAULT 1,
  "attempt" INTEGER NOT NULL,
  "host" VARCHAR(255) NOT NULL,
  "status" "NotificationStatus" NOT NULL,
  "category" TEXT,
  "httpStatus" INTEGER,
  "durationMs" INTEGER NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DeliveryAttempt_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Notification_replayOfId_idx" ON "Notification"("replayOfId");
CREATE INDEX "DeliveryAttempt_notificationId_cycle_attempt_idx" ON "DeliveryAttempt"("notificationId", "cycle", "attempt");
CREATE INDEX "DeliveryAttempt_host_createdAt_idx" ON "DeliveryAttempt"("host", "createdAt");

ALTER TABLE "Notification"
  ADD CONSTRAINT "Notification_replayOfId_fkey"
  FOREIGN KEY ("replayOfId") REFERENCES "Notification"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "DeliveryAttempt"
  ADD CONSTRAINT "DeliveryAttempt_notificationId_fkey"
  FOREIGN KEY ("notificationId") REFERENCES "Notification"("id") ON DELETE CASCADE ON UPDATE CASCADE;
