import { Request, RequestHandler } from "express";
import { timingSafeEqual } from "crypto";
import { logger } from "../utils/logger";

function getProvidedKey(req: Request): string | undefined {
  const { authorization } = req.headers;
  return (
    req.header("X-API-Key") ||
    (authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined)
  );
}

/**
 * Tells whether the request carries the right API key.
 *
 * The key is read from "X-API-Key: <key>" or "Authorization: Bearer <key>".
 * Always false when the server runs without an API key.
 */
export function hasValidApiKey(req: Request, apiKey: string | undefined): boolean {
  const provided = getProvidedKey(req);
  if (!apiKey || !provided) {
    return false;
  }
  const a = Buffer.from(apiKey);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Requires the API key, unless the server runs without one (UNSAFE_NO_API_KEY).
 */
export function createApiKeyAuth(apiKey: string | undefined): RequestHandler {
  return (req, res, next) => {
    if (!apiKey || hasValidApiKey(req, apiKey)) {
      next();
      return;
    }
    if (!getProvidedKey(req)) {
      res.status(401).json({ error: "API key required" });
      return;
    }
    logger.warn(`[AUTH] Invalid API key from ${req.ip}`);
    res.status(401).json({ error: "Unauthorized" });
  };
}
