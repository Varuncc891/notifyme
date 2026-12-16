import { spawn } from "node:child_process";
import path from "node:path";
import { superviseChildren } from "./lib/processSupervisor";

const processes = ["index.js", "worker.js"].map((entry) =>
  spawn(process.execPath, [path.join(__dirname, entry)], { stdio: "inherit" }),
);

const stop = superviseChildren(
  processes,
  (code) => process.exit(code),
  (code) => console.error(`API or worker child exited unexpectedly with code ${code ?? "unknown"}`),
);

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
