import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/prisma", () => ({ prisma: {} }));
vi.mock("../queue/notificationQueue", () => ({ notificationQueue: {} }));

import { calculateHeartbeatAgeMs } from "./metrics";

describe("worker heartbeat metric", () => {
  it("returns null when the Redis key is missing or invalid", () => {
    expect(calculateHeartbeatAgeMs(null, 1000)).toBeNull();
    expect(calculateHeartbeatAgeMs("invalid", 1000)).toBeNull();
  });

  it("returns the age in milliseconds and clamps future timestamps to zero", () => {
    expect(calculateHeartbeatAgeMs("900", 1000)).toBe(100);
    expect(calculateHeartbeatAgeMs("1100", 1000)).toBe(0);
  });
});
