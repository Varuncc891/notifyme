import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), create: vi.fn(), updateMany: vi.fn(),
  getJob: vi.fn(), enqueue: vi.fn(), remove: vi.fn(), getState: vi.fn(),
}));
vi.mock("../lib/prisma", () => ({ prisma: { notification: {
  findUnique: mocks.findUnique,
  findUniqueOrThrow: mocks.findUniqueOrThrow,
  create: mocks.create,
  updateMany: mocks.updateMany,
} } }));
vi.mock("../queue/notificationQueue", () => ({
  notificationQueue: { getJob: mocks.getJob },
  enqueueNotification: mocks.enqueue,
}));

import { NotificationActionError, replayNotification, retryNotification } from "./notifications";

const source = {
  id: "failed-id", type: "webhook", url: "https://example.com/private/path?token=secret", payload: { token: "secret" },
  status: "FAILED", retries: 4, lastError: "HTTP_5XX", httpStatus: 500, cycle: 2, replayOfId: null,
  createdAt: new Date("2026-01-01T00:00:00Z"), updatedAt: new Date("2026-01-01T00:00:00Z"),
};

describe("retry and replay service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUnique.mockResolvedValue(source);
    mocks.findUniqueOrThrow.mockResolvedValue({ ...source, status: "PENDING", retries: 0, cycle: 3, lastError: null, httpStatus: null });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.getState.mockResolvedValue("failed");
    mocks.getJob.mockResolvedValue({ getState: mocks.getState, remove: mocks.remove });
    mocks.remove.mockResolvedValue(undefined);
    mocks.enqueue.mockResolvedValue(undefined);
    mocks.create.mockImplementation(async ({ data }) => ({ ...source, ...data, status: "PENDING", retries: 0, cycle: 1 }));
  });

  it("claims a failed row, increments its cycle, removes the retained failed job, then enqueues the same id", async () => {
    const result = await retryNotification("failed-id");
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "failed-id", status: "FAILED" },
      data: { status: "PENDING", retries: 0, lastError: null, httpStatus: null, cycle: { increment: 1 } },
    });
    expect(mocks.remove.mock.invocationCallOrder[0]).toBeLessThan(mocks.enqueue.mock.invocationCallOrder[0]);
    expect(mocks.enqueue).toHaveBeenCalledWith("failed-id");
    expect(result).toMatchObject({ id: "failed-id", status: "PENDING", cycle: 3, host: "example.com" });
    expect(result).not.toHaveProperty("payload");
  });

  it("does not claim a row that is not FAILED", async () => {
    mocks.findUnique.mockResolvedValue({ ...source, status: "SUCCESS" });
    await expect(retryNotification("failed-id")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("replays into a new row with the original payload internally and returns only a summary", async () => {
    const result = await replayNotification("failed-id");
    const createData = mocks.create.mock.calls[0][0].data;
    expect(createData).toMatchObject({ type: "webhook", url: source.url, payload: source.payload, replayOfId: "failed-id", status: "PENDING" });
    expect(createData.id).not.toBe("failed-id");
    expect(result).toMatchObject({ id: createData.id, host: "example.com", status: "PENDING", enqueued: true });
    expect(result).not.toHaveProperty("payload");
    expect(JSON.stringify(result)).not.toContain("private/path");
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("leaves a persisted replay pending for the reconciler if enqueue fails", async () => {
    mocks.enqueue.mockRejectedValue(new Error("queue offline"));
    await expect(replayNotification("failed-id")).resolves.toMatchObject({ status: "PENDING", enqueued: false });
  });

  it("uses typed errors for missing records", async () => {
    mocks.findUnique.mockResolvedValue(null);
    await expect(retryNotification("missing")).rejects.toBeInstanceOf(NotificationActionError);
    await expect(replayNotification("missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
