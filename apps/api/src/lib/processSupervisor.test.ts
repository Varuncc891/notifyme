import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { superviseChildren } from "./processSupervisor";

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill = vi.fn((signal: NodeJS.Signals) => {
    queueMicrotask(() => {
      this.exitCode = 0;
      this.emit("exit", 0, null);
    });
    return true;
  });
}

describe("start-all child supervision", () => {
  afterEach(() => vi.useRealTimers());

  it.each([0, 1, null])("signals the sibling and exits non-zero when a child exits (%s)", async (code) => {
    const api = new FakeChild();
    const worker = new FakeChild();
    const exit = vi.fn();
    const unexpected = vi.fn();
    superviseChildren([api as any, worker as any], exit, unexpected);

    api.exitCode = code;
    api.emit("exit", code, null);
    await Promise.resolve();

    expect(worker.kill).toHaveBeenCalledWith("SIGTERM");
    expect(unexpected).toHaveBeenCalledWith(code);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("exits cleanly when the parent requests shutdown", async () => {
    const api = new FakeChild();
    const worker = new FakeChild();
    const exit = vi.fn();
    const stop = superviseChildren([api as any, worker as any], exit, vi.fn());

    stop("SIGTERM");
    await Promise.resolve();

    expect(api.kill).toHaveBeenCalledWith("SIGTERM");
    expect(worker.kill).toHaveBeenCalledWith("SIGTERM");
    expect(exit).toHaveBeenCalledWith(0);
  });
});
