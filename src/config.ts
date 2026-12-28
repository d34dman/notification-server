export interface ServerConfig {
  port: number;
  wsPort: number;
  redisUrl: string;
  /** Unset only when UNSAFE_NO_API_KEY is used. */
  apiKey?: string;
  /** True allows every origin. */
  allowedOrigins: string[] | true;
  trustProxy?: string | number;
  /** Open WebSocket connections per IP address. 0 means no limit. */
  maxConnectionsPerIp: number;
  /** Seconds until the message history of a quiet channel is dropped. */
  historyTtl: number;
  /** Seconds a session token stays valid. */
  tokenTtl: number;
  /** Seconds a new WebSocket connection has to send its token. */
  authTimeout: number;
  /** Seconds until a WebSocket connection is closed. */
  connectionMaxAge: number;
  /** Seconds between two checks for dead WebSocket connections. */
  heartbeatInterval: number;
}

/**
 * Parses the CORS_ORIGIN value: a comma-separated list, or "*" for all.
 */
export function parseCorsOrigins(corsOrigin: string | undefined): string[] | true {
  if (!corsOrigin || corsOrigin === "*") {
    return true;
  }
  return corsOrigin
    .split(",")
    .map(origin => origin.trim())
    .filter(origin => origin.length > 0);
}

/**
 * Parses the TRUST_PROXY value: a number of proxies, or addresses and subnets.
 */
export function parseTrustProxy(value: string | undefined): string | number | undefined {
  // "10.0.0.0/8" must not become 10 proxies, or clients could fake their IP.
  return value && /^\d+$/.test(value) ? Number(value) : value || undefined;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = parseInt(value || "", 10);
  return parsed > 0 ? parsed : fallback;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    port: positiveInt(env.PORT, 3000),
    wsPort: positiveInt(env.WS_PORT, 8080),
    redisUrl: env.REDIS_URL || "redis://localhost:6379",
    apiKey: env.API_KEY || undefined,
    allowedOrigins: parseCorsOrigins(env.CORS_ORIGIN),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    maxConnectionsPerIp: positiveInt(env.MAX_CONNECTIONS_PER_IP, 0),
    historyTtl: positiveInt(env.HISTORY_TTL, 7 * 24 * 60 * 60),
    tokenTtl: 60,
    authTimeout: 5,
    connectionMaxAge: 15 * 60,
    heartbeatInterval: 30,
  };
}
