import type IORedis from "ioredis";
import { logger } from "../lib/logger";

export const WORKER_HEARTBEAT_KEY = "notifyflow:worker:heartbeat";
const HEARTBEAT_INTERVAL_MS = 10_000;
const HEARTBEAT_TTL_MS = 30_000;

export function startWorkerHeartbeat(redis: Pick<IORedis, "set" | "del">): () => Promise<void> {
  const write = async () => {
    try {
      await redis.set(WORKER_HEARTBEAT_KEY, String(Date.now()), "PX", HEARTBEAT_TTL_MS);
    } catch (error) {
      logger.error({ error }, "Failed to write worker heartbeat");
    }
  };

  void write();
  const timer = setInterval(() => void write(), HEARTBEAT_INTERVAL_MS);
  return async () => {
    clearInterval(timer);
    try {
      await redis.del(WORKER_HEARTBEAT_KEY);
    } catch (error) {
      logger.error({ error }, "Failed to remove worker heartbeat");
    }
  };
}
