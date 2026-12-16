import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ Langfuse: vi.fn() }));
vi.mock("langfuse", () => ({ Langfuse: mocks.Langfuse }));

import { flushLangfuse, startAnalysisTrace } from "./tracing";

describe("Langfuse tracing wrapper", () => {
  afterEach(() => { vi.clearAllMocks(); });

  it("is a no-op without configured keys and does not throw", async () => {
    const trace = startAnalysisTrace({ host: "example.com" });
    expect(trace.trace).toBeNull();
    expect(() => trace.update({ status: "FAILED" })).not.toThrow();
    expect(() => trace.span("tool", { host: "example.com" }).end()).not.toThrow();
    await expect(flushLangfuse()).resolves.toBeUndefined();
    expect(mocks.Langfuse).not.toHaveBeenCalled();
  });
});
