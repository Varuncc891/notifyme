import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findUnique: vi.fn(), update: vi.fn(), deliveryAttemptCreate: vi.fn(), deliver: vi.fn(), child: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() }));
vi.mock("../lib/prisma", () => ({ prisma: { notification: { findUnique: mocks.findUnique, update: mocks.update }, deliveryAttempt: { create: mocks.deliveryAttemptCreate } } }));
vi.mock("../lib/logger", () => ({ logger: { child: mocks.child, error: mocks.error } }));
vi.mock("./deliver", () => ({ deliver: mocks.deliver }));
import { processNotification } from "./process";

const job = (attemptsMade: number) => ({ id: "n1", data: { notificationId: "n1" }, attemptsMade, opts: { attempts: 4 } }) as any;
describe("notification processor", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.child.mockReturnValue({ warn: mocks.warn, info: mocks.info, error: mocks.error }); mocks.findUnique.mockResolvedValue({ id: "n1", cycle: 2, status: "PENDING", url: "https://example.com/private/path?secret=x", payload: {} }); mocks.update.mockResolvedValue({}); mocks.deliveryAttemptCreate.mockResolvedValue({}); mocks.deliver.mockRejectedValue(new Error("temporary")); });
  it("records a successful attempt without storing the URL path or payload", async () => {
    mocks.deliver.mockResolvedValue({ status: 204 });
    await processNotification(job(0));
    expect(mocks.deliveryAttemptCreate).toHaveBeenCalledWith({ data: expect.objectContaining({
      notificationId: "n1", cycle: 2, attempt: 1, host: "example.com", status: "SUCCESS", category: null, httpStatus: 204,
    }) });
    expect(JSON.stringify(mocks.deliveryAttemptCreate.mock.calls)).not.toContain("private/path");
    expect(JSON.stringify(mocks.deliveryAttemptCreate.mock.calls)).not.toContain("secret=x");
  });
  it("does not fail delivery when attempt history cannot be written", async () => {
    mocks.deliver.mockResolvedValue({ status: 200 });
    mocks.deliveryAttemptCreate.mockRejectedValue(new Error("database unavailable"));
    await expect(processNotification(job(0))).resolves.toBeUndefined();
    expect(mocks.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "SUCCESS" }) }));
    expect(mocks.error).toHaveBeenCalledWith({ notificationId: "n1", cycle: 2, attempt: 1 }, "Failed to record delivery attempt");
  });
  it("keeps the third retryable failure PROCESSING", async () => {
    await expect(processNotification(job(2))).rejects.toThrow("UNKNOWN");
    expect(mocks.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ retries: 3, status: "PROCESSING" }) }));
    expect(mocks.deliveryAttemptCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ cycle: 2, attempt: 3, status: "FAILED", category: "UNKNOWN" }) });
  });
  it("marks the fourth retryable failure FAILED", async () => {
    await expect(processNotification(job(3))).rejects.toThrow("UNKNOWN");
    expect(mocks.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ retries: 4, status: "FAILED" }) }));
  });
  it.each(["SUCCESS", "FAILED"] as const)("does not deliver or update terminal %s rows", async (status) => {
    mocks.findUnique.mockResolvedValue({ id: "n1", status });
    await processNotification(job(0));
    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it("fails non-retryable responses immediately", async () => {
    mocks.deliver.mockRejectedValue({ response: { status: 404 } });
    await expect(processNotification(job(0))).rejects.toThrow("HTTP_4XX");
    expect(mocks.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ retries: 1, status: "FAILED", lastError: "HTTP_4XX" }) }));
  });
  it("logs only a safe error summary and never logs Axios config or agent internals", async () => {
    const axiosError = Object.assign(new Error("Request failed"), {
      code: "ERR_BAD_RESPONSE",
      config: { data: "sensitive payload", headers: { Authorization: "secret" }, httpsAgent: { secret: true } },
      request: { body: "sensitive payload" },
      response: { status: 502, data: { private: "response body" }, config: { httpsAgent: { secret: true } } },
    });
    mocks.deliver.mockRejectedValue(axiosError);
    await expect(processNotification(job(0))).rejects.toThrow("HTTP_5XX");
    expect(mocks.child).toHaveBeenCalledWith({ jobId: "n1", notificationId: "n1", attempt: 1 });
    const loggedFields = mocks.warn.mock.calls[0][0];
    expect(loggedFields).toMatchObject({
      category: "HTTP_5XX",
      httpStatus: 502,
      errorSummary: { name: "Error", message: "Request failed", code: "ERR_BAD_RESPONSE" },
    });
    const containsSensitiveKey = (value: unknown): boolean => {
      if (!value || typeof value !== "object") return false;
      return Object.entries(value).some(([key, nested]) => key === "config" || key === "httpsAgent" || containsSensitiveKey(nested));
    };
    expect(containsSensitiveKey(loggedFields)).toBe(false);
  });
});
