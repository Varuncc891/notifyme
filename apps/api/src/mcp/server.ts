import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { NotificationStatus } from "@prisma/client";
import { z } from "../lib/sdkZod";
import { prisma } from "../lib/prisma";
import { notificationQueue } from "../queue/notificationQueue";
import { NotificationActionError, notificationSummary, retryNotification, replayNotification, safeHost } from "../services/notifications";
import { WORKER_HEARTBEAT_KEY } from "../worker/heartbeat";

const boundedId = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
const statusSchema = z.enum(Object.values(NotificationStatus));

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

function failure(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function actionFailure(error: unknown) {
  if (error instanceof NotificationActionError) return failure(`${error.code}: ${error.message}`);
  return failure("Notification operation failed");
}

export function createMcpServer() {
  const server = new McpServer({ name: "notifyflow", version: "1.0.0" });

  server.tool("list_notifications", "List notification summaries. URLs are represented by hostname only; payloads are never returned.", {
    status: statusSchema.optional(),
    limit: z.number().int().min(1).max(100).default(20),
  } as any, async ({ status, limit }: any) => {
    const rows = await prisma.notification.findMany({
      where: status ? { status } : {},
      orderBy: { createdAt: "desc" },
      take: limit,
    });
    return result(rows.map(notificationSummary));
  });

  server.tool("get_notification", "Get one notification summary by ID. The hostname is shown without the URL path and the payload is omitted.", {
    id: boundedId,
  } as any, async ({ id }: any) => {
    const row = await prisma.notification.findUnique({ where: { id } });
    if (!row) return failure("NOT_FOUND: Notification not found");
    return result(notificationSummary(row));
  });

  server.tool("get_delivery_attempts", "Read delivery-attempt history for a notification. Results contain host, category, HTTP status, timing and counts only.", {
    id: boundedId,
    cycle: z.number().int().min(1).optional(),
  } as any, async ({ id, cycle }: any) => {
    const exists = await prisma.notification.findUnique({ where: { id }, select: { id: true } });
    if (!exists) return failure("NOT_FOUND: Notification not found");
    const attempts = await prisma.deliveryAttempt.findMany({
      where: { notificationId: id, ...(cycle === undefined ? {} : { cycle }) },
      orderBy: [{ cycle: "asc" }, { attempt: "asc" }],
      take: 100,
      select: { cycle: true, attempt: true, host: true, status: true, category: true, httpStatus: true, durationMs: true, createdAt: true },
    });
    return result(attempts.map((attempt) => ({ ...attempt, host: safeHost(`https://${attempt.host}`) })));
  });

  server.tool("get_metrics", "Get queue/database counts and worker heartbeat age.", {}, async () => {
    const [counts, grouped, heartbeat] = await Promise.all([
      notificationQueue.getJobCounts("waiting", "active", "delayed"),
      prisma.notification.groupBy({ by: ["status"], _count: true }),
      (async () => {
        try { return await (await notificationQueue.client).get(WORKER_HEARTBEAT_KEY); }
        catch { return null; }
      })(),
    ]);
    const database = Object.fromEntries(Object.values(NotificationStatus).map((status) => [status, 0])) as Record<string, number>;
    for (const item of grouped) database[item.status] = item._count;
    const heartbeatTimestamp = heartbeat === null ? NaN : Number(heartbeat);
    return result({
      queue: { waiting: counts.waiting ?? 0, active: counts.active ?? 0, delayed: counts.delayed ?? 0 },
      database,
      worker: { heartbeatAgeMs: Number.isFinite(heartbeatTimestamp) ? Math.max(0, Date.now() - heartbeatTimestamp) : null },
    });
  });

  server.tool("retry_notification", "Retry a FAILED notification in place. This action is available only through the local MCP server.", {
    id: boundedId,
  } as any, async ({ id }: any) => {
    try { return result(await retryNotification(id)); }
    catch (error) { return actionFailure(error); }
  });

  server.tool("replay_notification", "Create a new notification that copies the original internally and records replayOfId. Payload and URL path are never returned.", {
    id: boundedId,
  } as any, async ({ id }: any) => {
    try { return result(await replayNotification(id)); }
    catch (error) { return actionFailure(error); }
  });

  return server;
}

export async function runMcpServer() {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const close = async () => {
    await server.close().catch(() => undefined);
    await notificationQueue.close().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
  };
  process.once("SIGINT", () => void close());
  process.once("SIGTERM", () => void close());
  return server;
}

if (require.main === module) {
  runMcpServer().catch((error) => {
    console.error("Failed to start NotifyFlow MCP server", error instanceof Error ? error.message : "unknown error");
    process.exitCode = 1;
  });
}
