import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { enqueueNotification, notificationQueue } from "../queue/notificationQueue";

export class NotificationActionError extends Error {
  constructor(readonly code: "NOT_FOUND" | "CONFLICT", message: string) {
    super(message);
    this.name = "NotificationActionError";
  }
}

export function safeHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 255) || "unknown";
  } catch {
    return "unknown";
  }
}

export function notificationSummary(notification: {
  id: string;
  type: string;
  url: string;
  status: string;
  retries: number;
  lastError: string | null;
  httpStatus: number | null;
  cycle: number;
  replayOfId: string | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: notification.id,
    type: notification.type,
    host: safeHost(notification.url),
    status: notification.status,
    retries: notification.retries,
    lastError: notification.lastError,
    httpStatus: notification.httpStatus,
    cycle: notification.cycle,
    replayOfId: notification.replayOfId,
    createdAt: notification.createdAt,
    updatedAt: notification.updatedAt,
  };
}

export async function retryNotification(id: string) {
  const row = await prisma.notification.findUnique({ where: { id } });
  if (!row) throw new NotificationActionError("NOT_FOUND", "Notification not found");
  if (row.status !== "FAILED") throw new NotificationActionError("CONFLICT", "Only FAILED notifications can be retried");

  const claim = await prisma.notification.updateMany({
    where: { id, status: "FAILED" },
    data: { status: "PENDING", retries: 0, lastError: null, httpStatus: null, cycle: { increment: 1 } },
  });
  if (claim.count !== 1) throw new NotificationActionError("CONFLICT", "Notification is no longer FAILED");
  const nextCycle = row.cycle + 1;

  try {
    const retainedJob = await notificationQueue.getJob(id);
    if (retainedJob) {
      const state = await retainedJob.getState();
      if (state !== "failed") throw new NotificationActionError("CONFLICT", "A retained notification job is not in the failed state");
      await retainedJob.remove();
    }
    await enqueueNotification(id);
  } catch (error) {
    await prisma.notification.updateMany({
      where: { id, status: "PENDING", cycle: nextCycle },
      data: { status: "FAILED", retries: row.retries, lastError: row.lastError, httpStatus: row.httpStatus },
    });
    throw error;
  }

  const updated = await prisma.notification.findUniqueOrThrow({ where: { id } });
  return notificationSummary(updated);
}

export async function replayNotification(id: string) {
  const original = await prisma.notification.findUnique({ where: { id } });
  if (!original) throw new NotificationActionError("NOT_FOUND", "Notification not found");

  const replay = await prisma.notification.create({
    data: {
      id: randomUUID(),
      type: original.type,
      url: original.url,
      payload: original.payload === null ? Prisma.JsonNull : original.payload as Prisma.InputJsonValue,
      replayOfId: original.id,
      status: "PENDING",
    },
  });
  let enqueued = true;
  try {
    await enqueueNotification(replay.id);
  } catch {
    // The worker reconciler will enqueue the persisted PENDING row.
    enqueued = false;
  }
  return { ...notificationSummary(replay), enqueued };
}
