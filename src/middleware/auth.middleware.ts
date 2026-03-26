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
// Cache the expected API key buffer to avoid per-request allocation.
// Re-computes only when the env var changes (supports runtime key rotation).
let cachedApiKey: string | undefined = process.env.API_KEY;
let expectedKeyBuffer: Buffer | null = cachedApiKey
  ? Buffer.from(cachedApiKey, "utf-8")
  : null;

function getExpectedKeyBuffer(): Buffer | null {
  const currentKey = process.env.API_KEY;
  if (currentKey !== cachedApiKey) {
    cachedApiKey = currentKey;
    expectedKeyBuffer = currentKey ? Buffer.from(currentKey, "utf-8") : null;
  }
  return expectedKeyBuffer;
}

export function apiKeyAuth(req: Request, res: Response, next: NextFunction): void {
  const expected = getExpectedKeyBuffer();

  // If API_KEY is not configured, skip authentication (backward compatible)
  if (!expected) {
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
  const provided = Buffer.from(providedKey, "utf-8");

  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    logger.warn(`[AUTH] Invalid API key from ${req.ip}`);
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  next();
}
