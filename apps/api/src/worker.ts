import { Worker, type ConnectionOptions } from "bullmq";
import { createRedisConnection } from "./queue/redis";
import { processNotification } from "./worker/process";
import { prisma } from "./lib/prisma";
import { logger } from "./lib/logger";
import { stopReconciler } from "./reconciler";
import { config } from "./config";
import { startWorkerHeartbeat } from "./worker/heartbeat";

if (config.allowPrivateWebhookTargets && config.nodeEnv !== "production") logger.warn({ setting: "ALLOW_PRIVATE_WEBHOOK_TARGETS" }, "Private webhook targets are allowed for development");

const redis = createRedisConnection();
const worker = new Worker("notificationQueue", processNotification, {
  connection: redis as unknown as ConnectionOptions,
  concurrency: config.workerConcurrency,
  settings: {
    backoffStrategy: (attemptsMade) => {
      const base = 2000 * 2 ** (attemptsMade - 1);
      return Math.round(base + Math.random() * base * 0.2);
    },
  },
});
const stopHeartbeat = startWorkerHeartbeat(redis);

let retentionPruneRunning = false;
async function pruneRetainedHistory() {
  if (config.retentionDays === 0 || retentionPruneRunning) return;
  retentionPruneRunning = true;
  const cutoff = new Date(Date.now() - config.retentionDays * 24 * 60 * 60 * 1000);
  try {
    const attempts = await prisma.deliveryAttempt.deleteMany({ where: { createdAt: { lt: cutoff } } });
    const notifications = await prisma.notification.deleteMany({
      where: { status: { in: ["SUCCESS", "FAILED"] }, updatedAt: { lt: cutoff } },
    });
    logger.info({ attempts: attempts.count, notifications: notifications.count, retentionDays: config.retentionDays }, "Pruned retained notification history");
  } catch {
    logger.error({ retentionDays: config.retentionDays }, "Failed to prune retained notification history");
  } finally {
    retentionPruneRunning = false;
  }
}

const retentionInterval = config.retentionDays > 0
  ? setInterval(() => void pruneRetainedHistory(), 24 * 60 * 60 * 1000)
  : undefined;
if (config.retentionDays > 0) void pruneRetainedHistory();

worker.on("completed", (job) => logger.info({ jobId: job.id, notificationId: job.data.notificationId }, "Queue job completed"));
worker.on("failed", (job, error) => logger.error({ error, jobId: job?.id, notificationId: job?.data.notificationId, attemptsMade: job?.attemptsMade }, "Queue job failed"));
worker.on("error", (error) => logger.error({ error }, "Worker error"));

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  const killTimer = setTimeout(() => process.exit(1), 10_000);
  logger.info({ signal }, "Worker shutdown started");
  stopReconciler();
  if (retentionInterval) clearInterval(retentionInterval);
  await worker.close();
  await stopHeartbeat();
  await (await import("./queue/notificationQueue")).notificationQueue.close();
  await prisma.$disconnect();
  if (redis.status !== "end") await redis.quit();
  clearTimeout(killTimer);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
