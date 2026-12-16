import { Job, UnrecoverableError } from "bullmq";
import { prisma } from "../lib/prisma";
import { logger } from "../lib/logger";
import { config } from "../config";
import { deliver } from "./deliver";
import { classify } from "./classify";

function safeHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 255) || "unknown";
  } catch {
    return "unknown";
  }
}

async function recordAttempt(data: {
  notificationId: string;
  cycle: number;
  attempt: number;
  host: string;
  status: "SUCCESS" | "FAILED";
  category: string | null;
  httpStatus: number | null;
  durationMs: number;
  startedAt: Date;
}) {
  try {
    await prisma.deliveryAttempt.create({ data });
  } catch {
    logger.error({ notificationId: data.notificationId, cycle: data.cycle, attempt: data.attempt }, "Failed to record delivery attempt");
  }
}

function summarizeError(error: unknown) {
  const value = error && typeof error === "object" ? error as { name?: unknown; message?: unknown; code?: unknown; stack?: unknown } : {};
  return {
    name: typeof value.name === "string" ? value.name : "Error",
    message: typeof value.message === "string" ? value.message : "Unknown error",
    code: typeof value.code === "string" ? value.code : null,
    ...(config.nodeEnv !== "production" && typeof value.stack === "string" ? { stack: value.stack } : {}),
  };
}

export async function processNotification(job: Job<{ notificationId: string }>): Promise<void> {
  const { notificationId } = job.data;
  const log = logger.child({ jobId: job.id, notificationId, attempt: job.attemptsMade + 1 });
  const row = await prisma.notification.findUnique({ where: { id: notificationId } });
  if (!row) { log.error("Notification row missing"); return; }
  if (row.status === "SUCCESS" || row.status === "FAILED") { log.info({ status: row.status }, "Terminal notification skipped"); return; }
  await prisma.notification.update({ where: { id: row.id }, data: { status: "PROCESSING" } });
  const attempt = job.attemptsMade + 1;
  const startedAt = new Date();
  const host = safeHost(row.url);
  try {
    const response = await deliver(row);
    await prisma.notification.update({ where: { id: row.id }, data: { status: "SUCCESS", retries: attempt, lastError: null, httpStatus: response.status } });
    await recordAttempt({ notificationId: row.id, cycle: row.cycle ?? 1, attempt, host, status: "SUCCESS", category: null, httpStatus: response.status, durationMs: Date.now() - startedAt.getTime(), startedAt });
    log.info({ httpStatus: response.status }, "Webhook delivered");
  } catch (error) {
    const result = classify(error);
    log.warn({ category: result.category, httpStatus: result.httpStatus ?? null, errorSummary: summarizeError(error) }, "Webhook delivery failed");
    const madeNow = attempt;
    const isFinal = !result.retryable || madeNow >= (job.opts.attempts ?? 1);
    await prisma.notification.update({ where: { id: row.id }, data: { retries: madeNow, lastError: result.category, httpStatus: result.httpStatus ?? null, status: isFinal ? "FAILED" : "PROCESSING" } });
    await recordAttempt({ notificationId: row.id, cycle: row.cycle ?? 1, attempt, host, status: "FAILED", category: result.category, httpStatus: result.httpStatus ?? null, durationMs: Date.now() - startedAt.getTime(), startedAt });
    if (result.retryable) throw new Error(result.category);
    throw new UnrecoverableError(result.category);
  }
}
