import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKER_HEARTBEAT_KEY, startWorkerHeartbeat } from "./heartbeat";

describe("worker heartbeat", () => {
  afterEach(() => vi.useRealTimers());

  it("writes the current epoch every 10 seconds with a 30 second TTL and removes it on stop", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const redis = { set: vi.fn().mockResolvedValue("OK"), del: vi.fn().mockResolvedValue(1) };

    const stop = startWorkerHeartbeat(redis as any);
    expect(redis.set).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenLastCalledWith(WORKER_HEARTBEAT_KEY, String(Date.now()), "PX", 30_000);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(redis.set).toHaveBeenCalledTimes(2);
    await stop();
    expect(redis.del).toHaveBeenCalledWith(WORKER_HEARTBEAT_KEY);
  });

  it("does not throw when Redis is unavailable", async () => {
    vi.useFakeTimers();
    const redis = { set: vi.fn().mockRejectedValue(new Error("offline")), del: vi.fn().mockRejectedValue(new Error("offline")) };
    const stop = startWorkerHeartbeat(redis as any);
    await Promise.resolve();
    await expect(stop()).resolves.toBeUndefined();
    expect(redis.set).toHaveBeenCalledOnce();
    expect(redis.del).toHaveBeenCalledWith(WORKER_HEARTBEAT_KEY);
  });
});
