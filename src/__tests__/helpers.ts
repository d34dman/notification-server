import { randomUUID } from "crypto";
import request from "supertest";
import { ServerConfig } from "../config";
import { NotificationServer } from "../server";
import { logger } from "../utils/logger";

export const API_KEY = "test-api-key";
export const auth = { "X-API-Key": API_KEY };

logger.level = process.env.LOG_LEVEL || "error";

export interface TestServer {
  url: string;
  wsUrl: string;
  api: ReturnType<typeof request>;
  stop: () => Promise<void>;
}

/**
 * Starts a server on free ports. Only Redis has to run already.
 */
export async function startServer(overrides: Partial<ServerConfig> = {}): Promise<TestServer> {
  const server = new NotificationServer({
    port: 0,
    wsPort: 0,
    redisUrl: process.env.REDIS_URL || "redis://localhost:6379",
    apiKey: API_KEY,
    allowedOrigins: true,
    maxConnectionsPerIp: 0,
    historyTtl: 60,
    tokenTtl: 60,
    authTimeout: 5,
    connectionMaxAge: 900,
    heartbeatInterval: 30,
    ...overrides,
  });
  const { port, wsPort } = await server.start();
  const url = `http://localhost:${port}`;
  return {
    url,
    wsUrl: `ws://localhost:${wsPort}`,
    api: request(url),
    stop: () => server.stop(),
  };
}

export const uniqueChannel = () => `test.${randomUUID()}`;
