import axios from "axios";
import { prisma } from "../lib/prisma";
import { notificationQueue } from "../queue/notificationQueue";
import { safeHost } from "../services/notifications";
import { z } from "../lib/sdkZod";
import { config } from "../config";
import { startAnalysisTrace } from "./tracing";

const analysisSchema = z.object({
  summary: z.string().min(1).max(600),
  likelyCauses: z.array(z.string().min(1).max(250)).min(1).max(3),
  recommendedActions: z.array(z.string().min(1).max(250)).min(1).max(4),
  confidence: z.enum(["low", "medium", "high"]),
}).strict();

export type FailureAnalysis = {
  summary: string;
  likelyCauses: string[];
  recommendedActions: string[];
  confidence: "low" | "medium" | "high";
};

export class AnalysisError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 502 | 503, message: string) {
    super(message);
    this.name = "AnalysisError";
  }
}

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "get_attempt_history",
      description: "Read this notification's sanitized delivery-attempt history.",
      parameters: { type: "object", properties: { notificationId: { type: "string" }, host: { type: "string" } }, required: ["notificationId", "host"] },
    },
  },
  {
    type: "function",
    function: {
      name: "get_host_failure_counts",
      description: "Read aggregate failure counts for this notification's host.",
      parameters: { type: "object", properties: { host: { type: "string" } }, required: ["host"] },
    },
  },
];

function completionUrl(baseUrl: string) {
  const base = baseUrl.replace(/\/+$/, "");
  return base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
}

function contentAsJson(content: unknown): unknown {
  if (typeof content !== "string") throw new AnalysisError(502, "The model did not return JSON");
  const text = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(text); }
  catch { throw new AnalysisError(502, "The model returned invalid JSON"); }
}

function assertModelConfig() {
  if (!config.aiEnabled) throw new AnalysisError(503, "AI analysis is disabled");
  if (!config.llmBaseUrl || !config.llmModel || !config.llmApiKey) throw new AnalysisError(503, "AI analysis is not configured");
}

async function safeCacheGet(key: string): Promise<FailureAnalysis | null> {
  try {
    const value = await (await notificationQueue.client).get(key);
    if (!value || Buffer.byteLength(value, "utf8") >= 2_048) return null;
    return analysisSchema.parse(JSON.parse(value)) as FailureAnalysis;
  } catch {
    return null;
  }
}

async function safeCacheSet(key: string, value: FailureAnalysis): Promise<void> {
  try {
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized, "utf8") < 2_048) {
      const client: any = await notificationQueue.client;
      await client.set(key, serialized, "EX", 86_400);
    }
  } catch {
    // Redis is best-effort; analysis continues without caching.
  }
}

function tokenUsage(response: any) {
  const usage = response?.usage;
  if (!usage) return undefined;
  const input = Number(usage.prompt_tokens ?? usage.input_tokens);
  const output = Number(usage.completion_tokens ?? usage.output_tokens);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return undefined;
  return { input, output, total: Number(usage.total_tokens ?? input + output) };
}

function safeToolOutput(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return Buffer.byteLength(text, "utf8") > 8_000 ? text.slice(0, 8_000) : text;
  } catch { return "{}"; }
}

export async function analyzeFailure(notificationId: string): Promise<{ analysis: FailureAnalysis; cached: boolean }> {
  assertModelConfig();
  const row = await prisma.notification.findUnique({ where: { id: notificationId } });
  if (!row) throw new AnalysisError(404, "Notification not found");
  if (row.status !== "FAILED") throw new AnalysisError(409, "Only FAILED notifications can be analyzed");

  const cacheKey = `analysis:${row.id}:${row.updatedAt.getTime()}:${row.cycle}`;
  const cached = await safeCacheGet(cacheKey);
  if (cached) return { analysis: cached, cached: true };

  const host = safeHost(row.url);
  const attempts = await prisma.deliveryAttempt.findMany({
    where: { notificationId: row.id, cycle: row.cycle },
    orderBy: { attempt: "asc" },
    take: 100,
    select: { cycle: true, attempt: true, host: true, status: true, category: true, httpStatus: true, durationMs: true },
  });
  const context = {
    host,
    status: row.status,
    attemptCount: attempts.length,
    attempts: attempts.map((attempt) => ({
      host: safeHost(`https://${attempt.host}`),
      status: attempt.status,
      category: attempt.category,
      httpStatus: attempt.httpStatus,
      durationMs: attempt.durationMs,
    })),
  };
  const trace = startAnalysisTrace(context);
  const system = "You analyze failed webhook delivery using only the supplied sanitized status and delivery-attempt history. Never ask for or infer payloads, URL paths, headers, credentials, or secrets. Use tools only for more sanitized history. Return one JSON object matching the requested schema.";
  const user = `Analyze this FAILED notification. Return JSON with summary, likelyCauses (1-3 strings), recommendedActions (1-4 strings), and confidence (low, medium, or high).\n${JSON.stringify(context)}`;
  let messages: any[] = [{ role: "system", content: system }, { role: "user", content: user }];
  const startTime = Date.now();
  let rounds = 0;
  let validated: FailureAnalysis | null = null;
  let retryValidation = false;

  while (true) {
    const remainingMs = 25_000 - (Date.now() - startTime);
    if (remainingMs <= 0) throw new AnalysisError(502, "AI analysis timed out");
    const generation = trace.generation({ model: config.llmModel, input: { context, round: rounds, validationRetry: retryValidation } });
    let response: any;
    try {
      const httpResponse = await axios.post(completionUrl(config.llmBaseUrl!), {
        model: config.llmModel,
        messages,
        tools: TOOL_DEFINITIONS,
        tool_choice: "auto",
        temperature: 0.1,
        max_tokens: 700,
      }, {
        headers: { Authorization: `Bearer ${config.llmApiKey}`, "Content-Type": "application/json" },
        timeout: remainingMs,
        signal: AbortSignal.timeout(remainingMs),
        maxRedirects: 0,
        proxy: false,
      });
      response = httpResponse.data;
      generation.end({ output: { finishReason: response?.choices?.[0]?.finish_reason ?? "unknown" }, usage: tokenUsage(response) } as any);
    } catch {
      generation.end({ output: { error: "LLM request failed" } });
      throw new AnalysisError(502, "AI analysis request failed");
    }

    const message = response?.choices?.[0]?.message;
    if (!message) throw new AnalysisError(502, "The model returned an empty response");
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (calls.length > 0) {
      if (retryValidation || rounds >= 5) throw new AnalysisError(502, "The model exceeded the tool-round limit");
      rounds += 1;
      messages = [...messages, message];
      for (const call of calls.slice(0, 5)) {
        const name = call?.function?.name;
        const span = trace.span(`tool:${typeof name === "string" ? name.slice(0, 60) : "unknown"}`, { notificationId: row.id, host });
        let output: unknown;
        try {
          // Model-supplied notification IDs and hosts are deliberately ignored.
          if (name === "get_attempt_history") {
            output = context.attempts;
          } else if (name === "get_host_failure_counts") {
            const counts = await prisma.deliveryAttempt.groupBy({
              by: ["category"],
              where: { host, createdAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } },
              _count: { _all: true },
              orderBy: { _count: { category: "desc" } },
              take: 10,
            });
            output = counts.map((item) => ({ category: item.category, count: item._count._all }));
          } else {
            output = { error: "Unknown tool" };
          }
        } catch {
          output = { error: "History is unavailable" };
        }
        const text = safeToolOutput(output);
        span.end({ output: { resultCount: Array.isArray(output) ? output.length : 0 } });
        messages = [...messages, { role: "tool", tool_call_id: String(call.id ?? "").slice(0, 128), content: text }];
      }
      continue;
    }

    let parsed: unknown;
    try { parsed = contentAsJson(message.content); }
    catch (error) {
      if (retryValidation) throw error;
      retryValidation = true;
      messages = [...messages, { role: "assistant", content: typeof message.content === "string" ? message.content.slice(0, 2_000) : "" }, {
        role: "user", content: "Your previous response was not valid JSON. Return only one valid JSON object matching the required fields and limits.",
      }];
      continue;
    }

    const checked = analysisSchema.safeParse(parsed);
    if (!checked.success) {
      if (retryValidation) throw new AnalysisError(502, "The model returned invalid analysis JSON");
      retryValidation = true;
      messages = [...messages, { role: "assistant", content: JSON.stringify(parsed).slice(0, 2_000) }, {
        role: "user", content: "Your JSON did not match the required schema. Return only a valid JSON object with summary, likelyCauses, recommendedActions, and confidence.",
      }];
      continue;
    }
    validated = checked.data as FailureAnalysis;
    trace.update({ analysis: validated });
    break;
  }

  if (!validated) throw new AnalysisError(502, "The model returned invalid analysis JSON");
  await safeCacheSet(cacheKey, validated);
  return { analysis: validated, cached: false };
}
