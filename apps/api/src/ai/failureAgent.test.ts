import { beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";

const mocks = vi.hoisted(() => ({
  config: { aiEnabled: true, llmBaseUrl: "https://llm.example/v1", llmModel: "test-model", llmApiKey: "test-key" },
  findUnique: vi.fn(), findAttempts: vi.fn(), groupBy: vi.fn(), redisGet: vi.fn(), redisSet: vi.fn(), trace: vi.fn(),
}));

vi.mock("../config", () => ({ config: mocks.config }));
vi.mock("../lib/prisma", () => ({ prisma: { notification: { findUnique: mocks.findUnique }, deliveryAttempt: { findMany: mocks.findAttempts, groupBy: mocks.groupBy } } }));
vi.mock("../queue/notificationQueue", () => ({ notificationQueue: { client: Promise.resolve({ get: mocks.redisGet, set: mocks.redisSet }) } }));
vi.mock("./tracing", () => ({ startAnalysisTrace: mocks.trace }));

import { AnalysisError, analyzeFailure } from "./failureAgent";
const postMock = vi.spyOn(axios, "post");

const row = {
  id: "notification-123", url: "https://hooks.example/private/path?secret=yes", status: "FAILED", cycle: 2,
  retries: 4, lastError: "HTTP_5XX", httpStatus: 500, updatedAt: new Date("2026-01-01T00:00:00Z"),
};
const valid = { summary: "The endpoint returned a server error.", likelyCauses: ["Temporary service outage"], recommendedActions: ["Check the receiver's status"] , confidence: "medium" };

function modelResponse(content: string) {
  return { data: { choices: [{ message: { content } }] } };
}

describe("failure analysis agent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    postMock.mockReset();
    Object.assign(mocks.config, { aiEnabled: true, llmBaseUrl: "https://llm.example/v1", llmModel: "test-model", llmApiKey: "test-key" });
    mocks.findUnique.mockResolvedValue(row);
    mocks.findAttempts.mockResolvedValue([{ cycle: 2, attempt: 4, host: "hooks.example", status: "FAILED", category: "HTTP_5XX", httpStatus: 500, durationMs: 31 }]);
    mocks.redisGet.mockResolvedValue(null);
    mocks.redisSet.mockResolvedValue("OK");
    mocks.trace.mockReturnValue({ generation: () => ({ end: vi.fn() }), span: () => ({ end: vi.fn() }), update: vi.fn() });
    postMock.mockResolvedValue(modelResponse(JSON.stringify(valid)) as any);
  });

  it("sends sanitized context, validates output, and caches it", async () => {
    const result = await analyzeFailure(row.id);
    expect(result).toEqual({ analysis: valid, cached: false });
    const request = postMock.mock.calls[0][1] as any;
    expect(JSON.stringify(request)).not.toContain("private/path");
    expect(JSON.stringify(request)).not.toContain("secret=yes");
    expect(request.messages[1].content).toContain("hooks.example");
    expect(Object.hasOwn(JSON.parse(request.messages[1].content.split("\n").at(-1)), "payload")).toBe(false);
    expect(mocks.redisSet).toHaveBeenCalledWith(expect.stringContaining("analysis:notification-123:"), JSON.stringify(valid), "EX", 86_400);
  });

  it("serves a valid cached response without calling the model", async () => {
    mocks.redisGet.mockResolvedValue(JSON.stringify(valid));
    await expect(analyzeFailure(row.id)).resolves.toEqual({ analysis: valid, cached: true });
    expect(postMock).not.toHaveBeenCalled();
  });

  it("retries schema validation once, then returns a model error", async () => {
    postMock.mockResolvedValueOnce(modelResponse("not json") as any).mockResolvedValueOnce(modelResponse("still not json") as any);
    await expect(analyzeFailure(row.id)).rejects.toMatchObject({ status: 502 });
    expect(postMock).toHaveBeenCalledTimes(2);
  });

  it("rejects non-FAILED notifications", async () => {
    mocks.findUnique.mockResolvedValue({ ...row, status: "SUCCESS" });
    await expect(analyzeFailure(row.id)).rejects.toBeInstanceOf(AnalysisError);
    expect(postMock).not.toHaveBeenCalled();
  });

  it("returns 503 while AI is disabled", async () => {
    mocks.config.aiEnabled = false;
    await expect(analyzeFailure(row.id)).rejects.toMatchObject({ status: 503 });
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });
});
