import express from "express";
import { createServer, IncomingMessage, Server } from "http";
import { AddressInfo } from "net";
import { WebSocketServer } from "ws";
import cors from "cors";
import helmet from "helmet";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import proxyAddr from "proxy-addr";
import Redis from "ioredis";
import { ServerConfig } from "./config";
import { createApiKeyAuth, hasValidApiKey } from "./middleware/auth.middleware";
import { errorHandler } from "./middleware/error.middleware";
import { NotificationService } from "./services/notification.service";
import { ConnectionManager } from "./services/connection.service";
import { SessionService } from "./services/session.service";
import { logger } from "./utils/logger";
import { isValidChannelName, isValidGroup } from "./utils/validation";

const MAX_CHANNELS = 500;
const MAX_MESSAGE_LENGTH = 65536;
const MAX_HISTORY = 1000;

/**
 * The HTTP API and the WebSocket server.
 *
 * All connections live in this process, so run one instance per Redis prefix.
 */
export class NotificationServer {
  private readonly redis: Redis;
  private readonly notifications: NotificationService;
  private readonly sessions: SessionService;
  private readonly connections: ConnectionManager;
  private readonly app: express.Express;
  private readonly http: Server;
  private wss?: WebSocketServer;

  constructor(private readonly config: ServerConfig) {
    // Fail fast without Redis. It only holds the history, live delivery goes on.
    this.redis = new Redis(config.redisUrl, {
      lazyConnect: true,
      enableOfflineQueue: false,
      commandTimeout: 500,
    });
    this.redis.on("error", error => logger.error(`[REDIS] ${error.message}`));
    this.notifications = new NotificationService(this.redis, config.historyTtl);
    this.sessions = new SessionService(config.tokenTtl);
    this.connections = new ConnectionManager(
      this.sessions,
      config.authTimeout,
      config.connectionMaxAge,
      config.heartbeatInterval
    );
    this.app = this.createApp();
    this.http = createServer(this.app);
  }

  /**
   * Starts listening and returns the ports in use.
   */
  public async start(): Promise<{ port: number; wsPort: number }> {
    const { allowedOrigins, maxConnectionsPerIp } = this.config;
    if (allowedOrigins === true) {
      logger.warn(
        "[CORS] CORS is set to allow ALL origins. Set CORS_ORIGIN to restrict in production."
      );
    }
    // Errors are logged by the listener above, and ioredis tries again by itself.
    await this.redis.connect().catch(() => undefined);
    const wss = new WebSocketServer({
      port: this.config.wsPort,
      perMessageDeflate: false, // Disable compression to reduce CPU overhead
      maxPayload: 8 * 1024,
      verifyClient: (info, callback) => {
        if (allowedOrigins !== true && !allowedOrigins.includes(info.origin)) {
          logger.warn(`Rejected WebSocket connection from unauthorized origin: ${info.origin}`);
          callback(false, 403, "Origin not allowed");
          return;
        }
        const address = this.getAddress(info.req);
        if (
          maxConnectionsPerIp &&
          this.connections.countConnections(address) >= maxConnectionsPerIp
        ) {
          logger.warn(`Rejected WebSocket connection, too many from ${address}`);
          callback(false, 429, "Too many connections");
          return;
        }
        callback(true);
      },
    });
    this.wss = wss;
    wss.on("connection", (ws, req) => this.connections.handleConnection(ws, this.getAddress(req)));
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        wss.once("listening", resolve);
        wss.once("error", reject);
      }),
      new Promise<void>((resolve, reject) => {
        this.http.once("error", reject);
        this.http.listen(this.config.port, resolve);
      }),
    ]);
    const port = (this.http.address() as AddressInfo).port;
    const wsPort = (wss.address() as AddressInfo).port;
    logger.info(`HTTP server running on port ${port}`);
    logger.info(`WebSocket server running on port ${wsPort}`);
    return { port, wsPort };
  }

  public async stop(): Promise<void> {
    this.connections.stop();
    this.wss?.clients.forEach(ws => ws.terminate());
    this.wss?.close();
    await new Promise<void>(resolve => {
      this.http.close(() => resolve());
      this.http.closeIdleConnections();
    });
    this.redis.disconnect();
  }

  /**
   * Returns the client's address, or its network for IPv6. Follows TRUST_PROXY.
   */
  private getAddress(req: IncomingMessage): string {
    // The address is missing when the client is gone already.
    return ipKeyGenerator(proxyAddr(req, this.app.get("trust proxy fn")) || "unknown");
  }

  private createApp(): express.Express {
    const { allowedOrigins, apiKey, trustProxy } = this.config;
    const app = express();
    // Needed behind a reverse proxy, so that rate limits and logs use the real IP.
    if (trustProxy !== undefined) {
      app.set("trust proxy", trustProxy);
    }

    app.use(
      helmet({
        crossOriginEmbedderPolicy: false,
        crossOriginResourcePolicy: { policy: "cross-origin" },
        crossOriginOpenerPolicy: { policy: "same-origin" },
      })
    );
    app.use(
      cors({
        origin: allowedOrigins,
        methods: ["GET", "POST", "DELETE"],
        allowedHeaders: ["Content-Type", "Authorization", "X-API-Key"],
        credentials: true,
      })
    );
    // Drupal and other backends send all their calls from one address, so callers
    // with the API key are not limited.
    const limiter = (max: number) =>
      rateLimit({
        windowMs: 60 * 1000,
        max,
        skip: req => hasValidApiKey(req, apiKey),
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: "Too many requests, please try again later" },
      });
    app.use("/api", limiter(100));

    // Unauthenticated monitoring endpoint
    app.get("/api/health", (_req, res) => {
      res.status(200).json({ status: "ok", timestamp: new Date().toISOString() });
    });

    // All routes below require the API key when one is set.
    const api = express.Router();
    api.use(createApiKeyAuth(apiKey));
    const mutationLimiter = limiter(30);
    api.post("/{*path}", mutationLimiter);
    api.delete("/{*path}", mutationLimiter);
    // Only now, so that nobody can make the server parse JSON without a limit.
    // JSON may need 6 bytes for one character of a message.
    api.use(express.json({ limit: "400kb" }));
    this.addRoutes(api);
    app.use("/api", api);
    app.use(errorHandler);
    return app;
  }

  private addRoutes(api: express.Router): void {
    api.get("/ws/stats", (_req, res) => {
      const memory = process.memoryUsage();
      const toMb = (bytes: number) => Math.round(bytes / 1024 / 1024);
      res.json({
        websocket: this.connections.getStats(),
        memory: {
          rss: toMb(memory.rss),
          heapUsed: toMb(memory.heapUsed),
          heapTotal: toMb(memory.heapTotal),
          external: toMb(memory.external),
        },
        uptime: Math.round(process.uptime()),
        timestamp: new Date().toISOString(),
        units: { memory: "MB", uptime: "s" },
      });
    });

    // Creates a session that may follow the given channels. The backend decides
    // who may follow what, before it calls this.
    api.post("/sessions", (req, res) => {
      const { channels, group, user, accessAge } = req.body ?? {};
      if (!Array.isArray(channels) || !channels.length || channels.length > MAX_CHANNELS) {
        return res
          .status(400)
          .json({ error: `Channels must be a list of 1 to ${MAX_CHANNELS} channel names` });
      }
      for (const channel of channels) {
        const check = isValidChannelName(channel);
        if (!check.valid) {
          return res.status(400).json({ error: check.error });
        }
      }
      for (const [name, value] of Object.entries({ Group: group, User: user })) {
        if (value !== undefined && !isValidGroup(value)) {
          return res.status(400).json({
            error: `${name} must be 1-128 letters, numbers, hyphens, underscores or dots`,
          });
        }
      }
      if (accessAge !== undefined && !(typeof accessAge === "number" && accessAge >= 0)) {
        return res.status(400).json({ error: "accessAge must be a number of seconds" });
      }
      if (group !== undefined && this.sessions.isRemovedGroup(group)) {
        return res.status(409).json({ error: "This group was removed" });
      }
      const isOutdated = this.sessions.isOutdated(channels, user, accessAge);
      if (isOutdated && accessAge !== undefined) {
        return res.status(409).json({ error: "Access has changed, check it again" });
      }
      res.set("Cache-Control", "no-store");
      res.status(201).json(this.sessions.create(channels, group, user, isOutdated));
    });

    // Removes one client or a whole group. Unknown ones are fine: the result is
    // the same.
    api.delete("/sessions/:clientId", (req, res) => {
      res.json({ closedConnections: this.connections.removeClient(req.params.clientId) });
    });
    api.delete("/groups/:group", (req, res) => {
      res.json({ closedConnections: this.connections.removeGroup(req.params.group) });
    });

    // Closes all connections of a channel or user. The clients come back, and the
    // backend checks access again. The name is not part of the path, because
    // proxies may change or refuse an encoded slash.
    api.post("/recheck", (req, res) => {
      const { channel, user } = req.body ?? {};
      if ((channel === undefined) === (user === undefined)) {
        return res.status(400).json({ error: "Either a channel or a user is required" });
      }
      if (user !== undefined) {
        return isValidGroup(user)
          ? res.json({ closedConnections: this.connections.recheck({ user }) })
          : res.status(400).json({ error: "The user is not valid" });
      }
      const check = isValidChannelName(channel);
      if (!check.valid) {
        return res.status(400).json({ error: check.error });
      }
      res.json({ closedConnections: this.connections.recheck({ channel }) });
    });

    // Publishes a message. It is fine if nobody follows the channel.
    api.post("/notifications", async (req, res) => {
      const { channel, message } = req.body ?? {};
      if (!channel || !message) {
        return res.status(400).json({ error: "Channel and message are required" });
      }
      if (typeof message !== "string" || message.length > MAX_MESSAGE_LENGTH) {
        return res
          .status(400)
          .json({ error: `Message must be a string of up to ${MAX_MESSAGE_LENGTH} characters` });
      }
      const channelCheck = isValidChannelName(channel);
      if (!channelCheck.valid) {
        return res.status(400).json({ error: channelCheck.error });
      }
      const notification = this.notifications.createNotification(channel, message);
      this.connections.broadcast(notification);
      try {
        await this.notifications.storeNotification(notification);
      } catch (error) {
        // Delivery matters more than the history, so this is still a success.
        logger.error(`Error storing notification: ${error}`);
      }
      res.json(notification);
    });

    // Returns the latest messages of a channel, newest first.
    api.get("/notifications/:channel", async (req, res) => {
      const { channel } = req.params;
      const channelCheck = isValidChannelName(channel);
      if (!channelCheck.valid) {
        return res.status(400).json({ error: channelCheck.error });
      }
      const limit = Number(req.query.limit ?? 10);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_HISTORY) {
        return res.status(400).json({ error: `Limit must be a number from 1 to ${MAX_HISTORY}` });
      }
      try {
        res.json(await this.notifications.getNotifications(channel, limit));
      } catch (error) {
        logger.error(`Error getting notifications: ${error}`);
        res.status(500).json({ error: "Failed to get notifications" });
      }
    });
  }
}
