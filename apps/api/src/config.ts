import "dotenv/config";

const workerConcurrency = Number(process.env.WORKER_CONCURRENCY ?? 5);
if (!Number.isInteger(workerConcurrency) || workerConcurrency < 1) {
  throw new Error("WORKER_CONCURRENCY must be a positive integer");
}
const retentionDays = Number(process.env.RETENTION_DAYS ?? 0);
if (!Number.isInteger(retentionDays) || retentionDays < 0) {
  throw new Error("RETENTION_DAYS must be a non-negative integer");
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL,
  redisUrl: process.env.REDIS_URL || undefined,
  redisHost: process.env.REDIS_HOST ?? "localhost",
  redisPort: Number(process.env.REDIS_PORT ?? 6379),
  redisPassword: process.env.REDIS_PASSWORD || undefined,
  redisTls: process.env.REDIS_TLS === "true",
  nodeEnv: process.env.NODE_ENV ?? "development",
  allowPrivateWebhookTargets: process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS === "true",
  workerConcurrency,
  retentionDays,
  corsOrigin: process.env.CORS_ORIGIN,
  aiEnabled: process.env.AI_ENABLED === "true",
  llmBaseUrl: process.env.LLM_BASE_URL,
  llmModel: process.env.LLM_MODEL,
  llmApiKey: process.env.LLM_API_KEY,
  langfusePublicKey: process.env.LANGFUSE_PUBLIC_KEY,
  langfuseSecretKey: process.env.LANGFUSE_SECRET_KEY,
  langfuseBaseUrl: process.env.LANGFUSE_BASEURL,
};
