import { Request, Response, NextFunction } from "express";
import { timingSafeEqual } from "crypto";
import { logger } from "../utils/logger";

/**
 * API Key authentication middleware.
 * When API_KEY env var is set, requires valid API key in requests.
 * When API_KEY is not set, allows all requests (backward compatible).
 *
 * Accepts key via:
 *   - Authorization: Bearer <key>
 *   - X-API-Key: <key>
 */
export function apiKeyAuth(req: Request, res: Response, next: NextFunction): void {
  const apiKey = process.env.API_KEY;

  // If API_KEY is not configured, skip authentication (backward compatible)
  if (!apiKey) {
    next();
    return;
  }

  // Extract token from headers
  const authHeader = req.headers.authorization;
  const xApiKey = req.headers["x-api-key"] as string | undefined;

  let providedKey: string | undefined;

  if (xApiKey) {
    providedKey = xApiKey;
  } else if (authHeader && authHeader.startsWith("Bearer ")) {
    providedKey = authHeader.slice(7);
  }

  if (!providedKey) {
    res.status(401).json({ error: "API key required" });
    return;
  }

  // Use timing-safe comparison to prevent timing attacks
  const expected = Buffer.from(apiKey, "utf-8");
  const provided = Buffer.from(providedKey, "utf-8");

  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    logger.warn(`[AUTH] Invalid API key from ${req.ip}`);
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  next();
}
