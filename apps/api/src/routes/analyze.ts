import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { AnalysisError, analyzeFailure } from "../ai/failureAgent";
import { logger } from "../lib/logger";

const router = Router();
const analyzeRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ message: "Too many requests, please try again later" }),
});

router.post("/", analyzeRateLimit, async (req, res) => {
  const id = req.body?.id;
  if (typeof id !== "string" || id.length < 1 || id.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(id)) {
    return res.status(400).json({ message: "id must be a bounded notification identifier" });
  }
  try {
    const result = await analyzeFailure(id);
    return res.json(result);
  } catch (error) {
    if (error instanceof AnalysisError) return res.status(error.status).json({ message: error.message });
    logger.error({ notificationId: id }, "Failure analysis failed");
    return res.status(502).json({ message: "AI analysis failed" });
  }
});

export default router;
