import { config } from "../config";

const { Langfuse }: { Langfuse: new (options: Record<string, unknown>) => any } = require("langfuse");
let client: any | null | undefined;

function getClient(): any | null {
  if (client !== undefined) return client;
  if (!config.langfusePublicKey || !config.langfuseSecretKey) {
    client = null;
    return client;
  }
  try {
    client = new Langfuse({
      publicKey: config.langfusePublicKey,
      secretKey: config.langfuseSecretKey,
      ...(config.langfuseBaseUrl ? { baseUrl: config.langfuseBaseUrl } : {}),
    });
  } catch {
    client = null;
  }
  return client;
}

export function startAnalysisTrace(input: Record<string, unknown>) {
  const inactive = {
    trace: null as any,
    generation: (_data: Record<string, unknown>) => ({ end: (_result?: Record<string, unknown>) => undefined }),
    span: (_name: string, _input: Record<string, unknown>) => ({ end: (_output?: Record<string, unknown>) => undefined }),
    update: (_output: Record<string, unknown>) => undefined,
  };
  const langfuse = getClient();
  if (!langfuse) return inactive;

  try {
    const trace = langfuse.trace({ name: "notification-failure-analysis", input });
    return {
      trace,
      generation: (data: Record<string, unknown>) => {
        try {
          const generation = langfuse.generation({ traceId: trace.id, name: "failure-agent", ...data } as any);
          return { end: (result?: Record<string, unknown>) => { try { generation.end(result as any); } catch { /* best effort */ } } };
        }
        catch { return { end: (_result?: Record<string, unknown>) => undefined }; }
      },
      span: (name: string, spanInput: Record<string, unknown>) => {
        try {
          const span = langfuse.span({ traceId: trace.id, name, input: spanInput });
          return { end: (output?: Record<string, unknown>) => { try { span.end({ output }); } catch { /* best effort */ } } };
        }
        catch { return { end: (_output?: Record<string, unknown>) => undefined }; }
      },
      update: (output: Record<string, unknown>) => {
        try { trace.update({ output }); } catch { /* tracing must not affect analysis */ }
      },
    };
  } catch {
    return inactive;
  }
}

export async function flushLangfuse(timeoutMs = 1_000): Promise<void> {
  const langfuse = getClient();
  if (!langfuse) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      langfuse.flushAsync(),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
  } catch {
    // Tracing is best effort and must never prevent shutdown.
  } finally {
    if (timer) clearTimeout(timer);
  }
}
