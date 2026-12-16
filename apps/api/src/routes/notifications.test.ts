import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/prisma", () => ({ prisma: {} }));
vi.mock("../queue/notificationQueue", () => ({ enqueueNotification: vi.fn(), notificationQueue: {} }));

import { publicNotification } from "./notifications";

describe("public notification projection", () => {
  it("keeps only the URL scheme and host and omits the payload", () => {
    const result = publicNotification({
      id: "notification-id",
      url: "https://hooks.example.test/private/path?token=secret#fragment",
      payload: { apiKey: "secret" },
      status: "FAILED",
    });

    expect(result).toEqual({ id: "notification-id", url: "https://hooks.example.test", status: "FAILED" });
    expect(result).not.toHaveProperty("payload");
  });

  it("does not expose malformed legacy URLs", () => {
    expect(publicNotification({ url: "not a URL", payload: null })).toEqual({ url: "" });
  });
});
