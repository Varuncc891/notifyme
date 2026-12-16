import type { ChildProcess } from "node:child_process";

export function superviseChildren(
  children: ChildProcess[],
  exit: (code: number) => void,
  onUnexpectedExit: (code: number | null) => void,
  gracePeriodMs = 10_000,
) {
  let shuttingDown = false;

  const stop = (signal: NodeJS.Signals, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;

    const pending = children.filter((child) => child.exitCode === null && child.signalCode === null);
    if (pending.length === 0) {
      exit(exitCode);
      return;
    }

    let remaining = pending.length;
    const timeout = setTimeout(() => {
      for (const child of pending) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
      exit(1);
    }, gracePeriodMs);

    for (const child of pending) {
      child.once("exit", () => {
        remaining -= 1;
        if (remaining === 0) {
          clearTimeout(timeout);
          exit(exitCode);
        }
      });
    }
    for (const child of pending) child.kill(signal);
  };

  for (const child of children) {
    child.once("error", () => {
      onUnexpectedExit(null);
      stop("SIGTERM", 1);
    });
    child.once("exit", (code) => {
      if (shuttingDown) return;
      onUnexpectedExit(code);
      stop("SIGTERM", 1);
    });
  }

  return stop;
}
