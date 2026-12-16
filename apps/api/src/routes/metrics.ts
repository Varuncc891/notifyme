import { Router } from "express";
import { NotificationStatus } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { notificationQueue } from "../queue/notificationQueue";
import { WORKER_HEARTBEAT_KEY } from "../worker/heartbeat";

const router = Router();

export function calculateHeartbeatAgeMs(value: string | null, now = Date.now()): number | null {
  const timestamp = value === null ? NaN : Number(value);
  return Number.isFinite(timestamp) ? Math.max(0, now - timestamp) : null;
}

router.get("/", async (_req, res) => {
  const [counts, grouped] = await Promise.all([
    notificationQueue.getJobCounts("waiting", "active", "delayed"),
    prisma.notification.groupBy({ by: ["status"], _count: true }),
  ]);
  let ageMs: number | null = null;
  try {
    ageMs = calculateHeartbeatAgeMs(await (await notificationQueue.client).get(WORKER_HEARTBEAT_KEY));
  } catch {
    // Metrics remain available if the worker key cannot be read.
  }
  const database = Object.fromEntries(Object.values(NotificationStatus).map((status) => [status, 0])) as Record<NotificationStatus, number>;
  for (const item of grouped) database[item.status] = item._count;
  res.json({ queue: { waiting: counts.waiting ?? 0, active: counts.active ?? 0, delayed: counts.delayed ?? 0 }, database, worker: { heartbeatAgeMs: ageMs } });
});
export default router;
