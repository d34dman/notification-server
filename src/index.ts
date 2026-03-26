import express from "express";
import { createServer } from "http";
import { WebSocketServer } from "ws";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import { v4 as uuidv4 } from "uuid";
import Redis from "ioredis";
import { logger } from "./utils/logger";
import { NotificationService } from "./services/notification.service";
import { WebSocketManager } from "./services/websocket.service";
import { SubscriptionService } from "./services/subscription.service";
import { errorHandler } from "./middleware/error.middleware";
import { apiKeyAuth } from "./middleware/auth.middleware";
import { validateEnv } from "./utils/env";
import { AccessControlService } from "./services/access-control.service";
import { redisKeys } from "./utils/redis-keys";
import { isValidChannelName, isValidClientId } from "./utils/validation";

// Import version info with fallback for development
let versionInfo: {
  name: string;
  version: string;
  shortCommitHash: string;
  commitHash: string;
  buildTime: string;
};

try {
  versionInfo = require("./version.json");
} catch {
  // Fallback for development when version.json doesn't exist
  const packageJson = require("../package.json");
  versionInfo = {
    name: packageJson.name,
    version: packageJson.version,
    shortCommitHash: "dev",
    commitHash: "development",
    buildTime: new Date().toISOString(),
  };
}

// Load environment variables
const envLoaded = dotenv.config();
if (!envLoaded) {
  logger.error("❌ Failed to load environment variables");
  process.exit(1);
}
logger.debug("[ENV] Environment variables loaded successfully");

// Validate environment variables
try {
  validateEnv();
  logger.debug("[ENV] Environment variables validated successfully");
} catch (error) {
  logger.error("❌ Environment validation failed:", error);
  process.exit(1);
}

// Set logger level
logger.level = process.env.LOG_LEVEL || "info";
logger.debug(`[LOGGER] Log level set to: ${logger.level}`);

// Log application version with commit hash
logger.info(`🚀 Starting ${versionInfo.name}`);
logger.info(`Version: ${versionInfo.version} (${versionInfo.shortCommitHash})`);
logger.info(`Commit hash: ${versionInfo.commitHash}`);
logger.info(`Build time: ${versionInfo.buildTime}`);

// Create Express app
const app = express();

// Trust the first proxy (required for correct req.ip behind reverse proxies).
// This ensures rate limiting is per-client and auth logs show real IPs.
const trustProxy = process.env.TRUST_PROXY;
if (trustProxy) {
  const parsed = parseInt(trustProxy, 10);
  app.set("trust proxy", isNaN(parsed) ? trustProxy : parsed);
  logger.debug(`[SERVER] trust proxy set to: ${trustProxy}`);
}

const httpServer = createServer(app);
logger.debug("[SERVER] Express app and HTTP server initialized");

// Parse CORS origins from environment variable
const parseCorsOrigins = (corsOrigin: string): string[] | boolean => {
  if (!corsOrigin || corsOrigin === "*") {
    return true; // Allow all origins
  }
  // Split by comma and trim whitespace
  return corsOrigin
    .split(",")
    .map(origin => origin.trim())
    .filter(origin => origin.length > 0);
};

const allowedOrigins = parseCorsOrigins(process.env.CORS_ORIGIN || "*");
if (allowedOrigins === true) {
  logger.warn("[CORS] CORS is set to allow ALL origins. Set CORS_ORIGIN to restrict in production.");
}

// Create WebSocket server with CORS configuration
const wss = new WebSocketServer({
  port: parseInt(process.env.WS_PORT || "8080", 10),
  perMessageDeflate: false, // Disable compression to reduce CPU overhead
  maxPayload: 100 * 1024, // 100KB max message size
  verifyClient: (info, callback) => {
    const origin = info.origin || info.req.headers.origin;

    // If allowedOrigins is true, allow all origins
    if (allowedOrigins === true) {
      callback(true);
      return;
    }

    // Check if origin is in the allowed list
    if (Array.isArray(allowedOrigins) && origin && allowedOrigins.includes(origin)) {
      callback(true);
    } else {
      logger.warn(
        `Rejected WebSocket connection from unauthorized origin: ${origin || "undefined"}`
      );
      callback(false, 403, "Origin not allowed");
    }
  },
});
logger.debug(`[WS] WebSocket server initialized on port ${process.env.WS_PORT || "8080"}`);

// Create Redis client
const redisClient = new Redis(process.env.REDIS_URL || "redis://localhost:6379");

// Redis client will connect automatically on first operation

// Create services
const notificationService = new NotificationService(redisClient);
const subscriptionService = new SubscriptionService(redisClient);
const clientIdExpiration = parseInt(process.env.CLIENT_ID_EXPIRATION || "604800"); // Default 7 days in seconds
const accessControl = new AccessControlService(redisClient, clientIdExpiration);
const wsManager = new WebSocketManager(
  redisClient,
  accessControl,
  notificationService,
  subscriptionService
);
logger.debug("[SERVICES] All services initialized successfully");

// Middleware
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

app.use(express.json({ limit: "100kb" }));

// Rate limiting
const globalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later" },
});
app.use("/api", globalLimiter);

const mutationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later" },
});

// Unauthenticated monitoring endpoint
app.get("/api/health", (req, res) => {
  logger.debug("[API] Health check requested");
  res.status(200).json({ status: "ok", timestamp: new Date().toISOString() });
});

// Authenticated API router — all routes below require API key when API_KEY is set
const apiRouter = express.Router();
apiRouter.use(apiKeyAuth);
apiRouter.post("*", mutationLimiter);
apiRouter.delete("*", mutationLimiter);

apiRouter.get("/ws/stats", async (req, res) => {
  logger.debug("[API] WebSocket stats request received");
  try {
    const stats = wsManager.getConnectionStats();
    const memoryUsage = process.memoryUsage();

    res.json({
      websocket: stats,
      memory: {
        rss: Math.round(memoryUsage.rss / 1024 / 1024),
        heapUsed: Math.round(memoryUsage.heapUsed / 1024 / 1024),
        heapTotal: Math.round(memoryUsage.heapTotal / 1024 / 1024),
        external: Math.round(memoryUsage.external / 1024 / 1024),
      },
      uptime: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      units: {
        memory: "MB",
        uptime: "s",
      },
    });
  } catch (error) {
    logger.error("Error getting WebSocket stats:", error);
    res.status(500).json({ error: "Failed to get WebSocket statistics" });
  }
});

/**
 * Notification Service
 *
 * This endpoint is used to send notifications to a specific channel.
 *
 * @group Server API
 * @route POST /api/notifications
 * @param {string} req.body.channel - The channel to send the notification to.
 * @param {string} req.body.message - The message to send to the channel.
 * @returns {object} 200 - The notification object.
 * @returns {object} 400 - The error object.
 */
apiRouter.post("/notifications", async (req, res) => {
  logger.debug("[API] New notification request received");
  try {
    const { channel, message } = req.body;

    if (!channel || !message) {
      return res.status(400).json({ error: "Channel and message are required" });
    }

    if (typeof message !== "string" || message.length > 65536) {
      return res.status(400).json({ error: "Message must be a string of 64KB or fewer" });
    }

    const channelCheck = isValidChannelName(channel);
    if (!channelCheck.valid) {
      return res.status(400).json({ error: channelCheck.error });
    }

    // Check if channel exists
    const exists = await accessControl.validateChannel(channel);
    if (!exists) {
      return res.status(404).json({ error: "Channel not found" });
    }

    const notification = {
      id: uuidv4(),
      channel,
      message,
      timestamp: Date.now(),
    };

    // Store notification
    await notificationService.storeNotification(notification);

    // Broadcast to subscribers
    await wsManager.broadcastNotification(channel, notification);

    res.json(notification);
  } catch (error) {
    logger.error(`Error publishing notification: ${error}`);
    res.status(500).json({ error: "Failed to publish notification" });
  }
});

/**
 * Notification Service
 *
 * This endpoint is used to get notifications from a specific channel.
 *
 * @group Server API
 * @route GET /api/notifications/:channel
 * @param {string} req.params.channel - The channel to get notifications from.
 * @param {number} req.query.limit - The number of notifications to get.
 * @returns {object} 200 - The notifications object.
 * @returns {object} 400 - The error object.
 */
apiRouter.get("/notifications/:channel", async (req, res) => {
  logger.debug(`[API] Get notifications request for channel: ${req.params.channel}`);
  try {
    const { channel } = req.params;
    const channelCheck = isValidChannelName(channel);
    if (!channelCheck.valid) {
      return res.status(400).json({ error: channelCheck.error });
    }
    const rawLimit = Number(req.query.limit) || 10;
    const limit = Math.max(1, Math.min(rawLimit, 1000));

    // First check if the channel exists
    const exists = await accessControl.validateChannel(channel);
    if (!exists) {
      return res.status(404).json({ error: "Channel not found" });
    }

    const notifications = await notificationService.getNotifications(channel, limit);

    res.json(notifications);
  } catch (error) {
    logger.error("Error getting notifications:", error);
    res.status(500).json({ error: "Failed to get notifications" });
  }
});

/**
 * Subscription Service
 *
 * This endpoint is used to subscribe to a specific channel.
 *
 * @group Server API
 * @route POST /api/channels/:channel/subscribe
 * @param {string} req.params.channel - The channel to subscribe to.
 * @param {string} req.body.clientId - The client ID to subscribe to the channel with.
 * @returns {object} 200 - The message object.
 * @returns {object} 400 - The error object.
 */
apiRouter.post("/channels/:channel/subscribe", async (req, res) => {
  logger.debug(`[API] Subscribe request for channel: ${req.params.channel}`);
  const { channel } = req.params;
  const { clientId } = req.body;

  const channelCheck = isValidChannelName(channel);
  if (!channelCheck.valid) {
    return res.status(400).json({ error: channelCheck.error });
  }

  if (!clientId) {
    return res.status(400).json({ error: "Client ID is required" });
  }

  const clientCheck = isValidClientId(clientId);
  if (!clientCheck.valid) {
    return res.status(400).json({ error: clientCheck.error });
  }

  // First check if the channel exists
  const exists = await accessControl.validateChannel(channel);
  if (!exists) {
    return res.status(404).json({ error: "Channel not found" });
  }

  // Check if client has access to the channel
  const hasAccess = await accessControl.hasChannelAccess(clientId, channel);
  if (!hasAccess) {
    return res.status(403).json({ error: "Access denied to channel" });
  }

  try {
    // Enforce maxSubscribers limit
    const rules = await accessControl.getChannelRules(channel);
    const maxSubs = parseInt(rules.maxSubscribers || "0", 10);
    if (maxSubs > 0) {
      const subscribers = await subscriptionService.getChannelSubscribers(channel);
      if (subscribers.length >= maxSubs && !subscribers.includes(clientId)) {
        return res.status(403).json({ error: "Channel subscriber limit reached" });
      }
    }

    await subscriptionService.subscribe(clientId, channel);
    res.status(200).json({ message: `Subscribed to channel: ${channel}` });
  } catch (error) {
    logger.error("Error subscribing to channel:", error);
    res.status(500).json({ error: "Failed to subscribe to channel" });
  }
});

/**
 * Subscription Service
 *
 * This endpoint is used to unsubscribe from a specific channel.
 *
 * @group Server API
 * @route POST /api/channels/:channel/unsubscribe
 * @param {string} req.params.channel - The channel to unsubscribe from.
 * @param {string} req.body.clientId - The client ID to unsubscribe.
 * @returns {object} 200 - The message object.
 * @returns {object} 400 - The error object.
 */
apiRouter.post("/channels/:channel/unsubscribe", async (req, res) => {
  logger.debug(`[API] Unsubscribe request for channel: ${req.params.channel}`);
  const { channel } = req.params;
  const { clientId } = req.body;

  const channelCheck = isValidChannelName(channel);
  if (!channelCheck.valid) {
    return res.status(400).json({ error: channelCheck.error });
  }

  if (!clientId) {
    return res.status(400).json({ error: "Client ID is required" });
  }

  const clientCheck = isValidClientId(clientId);
  if (!clientCheck.valid) {
    return res.status(400).json({ error: clientCheck.error });
  }

  // Check if client has access to the channel
  const hasAccess = await accessControl.hasChannelAccess(clientId, channel);
  if (!hasAccess) {
    return res.status(403).json({ error: "Access denied to channel" });
  }

  try {
    await subscriptionService.unsubscribe(clientId, channel);
    res.status(200).json({ message: `Unsubscribed from channel: ${channel}` });
  } catch (error) {
    logger.error("Error unsubscribing from channel:", error);
    res.status(500).json({ error: "Failed to unsubscribe from channel" });
  }
});

/**
 * Subscription Service
 *
 * This endpoint is used to get the client's subscriptions.
 *
 * @group Server API
 * @route GET /api/clients/:clientId/subscriptions
 * @param {string} req.params.clientId - The client ID to get subscriptions for.
 * @returns {object} 200 - The subscriptions object.
 * @returns {object} 400 - The error object.
 */
apiRouter.get("/clients/:clientId/subscriptions", async (req, res) => {
  logger.debug(`[API] Get subscriptions request for client: ${req.params.clientId}`);
  const { clientId } = req.params;

  const clientCheck = isValidClientId(clientId);
  if (!clientCheck.valid) {
    return res.status(400).json({ error: clientCheck.error });
  }

  try {
    const subscriptions = await subscriptionService.getClientSubscriptions(clientId);
    res.json({ subscriptions });
  } catch (error) {
    logger.error("Error getting client subscriptions:", error);
    res.status(500).json({ error: "Failed to get client subscriptions" });
  }
});

/**
 * Subscription Service
 *
 * This endpoint is used to get the subscribers of a specific channel.
 *
 * @group Server API
 * @route GET /api/channels/:channel/subscribers
 * @param {string} req.params.channel - The channel to get subscribers for.
 * @returns {object} 200 - The subscribers object.
 * @returns {object} 400 - The error object.
 */
apiRouter.get("/channels/:channel/subscribers", async (req, res) => {
  logger.debug(`[API] Get subscribers request for channel: ${req.params.channel}`);
  const { channel } = req.params;

  const channelCheck = isValidChannelName(channel);
  if (!channelCheck.valid) {
    return res.status(400).json({ error: channelCheck.error });
  }

  try {
    const subscribers = await subscriptionService.getChannelSubscribers(channel);
    res.json({ subscriberCount: subscribers.length });
  } catch (error) {
    logger.error("Error getting channel subscribers:", error);
    res.status(500).json({ error: "Failed to get channel subscribers" });
  }
});

/**
 * Subscription Service
 *
 * This endpoint is used to check if a client is subscribed to a specific channel.
 *
 * @group Server API
 * @route GET /api/clients/:clientId/channels/:channel
 * @param {string} req.params.clientId - The client ID to check subscription for.
 * @param {string} req.params.channel - The channel to check subscription for.
 * @returns {object} 200 - The subscription status object.
 * @returns {object} 400 - The error object.
 */
apiRouter.get("/clients/:clientId/channels/:channel", async (req, res) => {
  logger.debug(
    `[API] Check access request for client: ${req.params.clientId}, channel: ${req.params.channel}`
  );
  const { clientId, channel } = req.params;

  const clientCheck = isValidClientId(clientId);
  if (!clientCheck.valid) {
    return res.status(400).json({ error: clientCheck.error });
  }
  const channelCheck = isValidChannelName(channel);
  if (!channelCheck.valid) {
    return res.status(400).json({ error: channelCheck.error });
  }

  try {
    const isSubscribed = await subscriptionService.isSubscribed(clientId, channel);
    res.json({ isSubscribed });
  } catch (error) {
    logger.error("Error checking subscription:", error);
    res.status(500).json({ error: "Failed to check subscription" });
  }
});

/**
 * Access Control Service
 *
 * This endpoint is used to generate a client ID.
 *
 * @group Server API
 * @route POST /api/clients
 * @param {object} req.body.metadata - The metadata to generate the client ID with.
 * @returns {object} 200 - The client ID object.
 * @returns {object} 400 - The error object.
 */
apiRouter.post("/clients", async (req, res) => {
  logger.debug("[API] Create client request received");
  try {
    const { clientId, metadata } = req.body;

    // Validate client ID format if provided
    if (clientId) {
      const clientCheck = isValidClientId(clientId);
      if (!clientCheck.valid) {
        return res.status(400).json({ error: clientCheck.error });
      }
    }

    // If clientId is provided, validate it exists in Redis
    if (clientId) {
      const isValid = await accessControl.validateClientId(clientId);
      if (isValid) {
        // Refresh expiration on successful validation
        await accessControl.refreshClientId(clientId);
        return res.status(200).json({
          clientId,
          message: "Client ID is valid",
        });
      }
    }

    // Generate new client ID using provided clientId or generate a new one
    const newClientId = await accessControl.generateClientId(metadata, clientId);
    res.status(201).json({
      clientId: newClientId,
      message: "New client ID generated",
    });
  } catch (error) {
    logger.error("Error in client ID generation:", error);
    res.status(500).json({
      error: "Failed to generate client ID",
    });
  }
});

/**
 * Access Control Service
 *
 * This endpoint is used to validate a client ID.
 *
 * @group Server API
 * @route GET /api/clients/:clientId
 * @param {string} req.params.clientId - The client ID to validate.
 * @returns {object} 200 - The validation status object.
 * @returns {object} 400 - The error object.
 */
apiRouter.get("/clients/:clientId", async (req, res) => {
  logger.debug(`[API] Get client request for ID: ${req.params.clientId}`);
  try {
    const { clientId } = req.params;
    const clientCheck = isValidClientId(clientId);
    if (!clientCheck.valid) {
      return res.status(400).json({ error: clientCheck.error });
    }
    const isValid = await accessControl.validateClientId(clientId);
    if (!isValid) {
      return res.status(400).json({ error: "Invalid client ID" });
    }
    // Refresh expiration on successful validation
    await accessControl.refreshClientId(clientId);
    res.json({ isValid });
  } catch (error) {
    logger.error("Error validating client ID:", error);
    res.status(500).json({ error: "Failed to validate client ID" });
  }
});

/**
 * Access Control Service
 *
 * This endpoint is used to create a channel.
 *
 * @group Server API
 * @route POST /api/channels
 * @param {string} req.body.channel - The channel to create.
 * @param {object} req.body.rules - The rules to create the channel with.
 * @returns {object} 201 - The channel object.
 * @returns {object} 400 - The error object.
 */
apiRouter.post("/channels", async (req, res) => {
  logger.debug("[API] Create channel request received");
  try {
    const { channel, rules } = req.body;

    if (!channel) {
      return res.status(400).json({ error: "Channel name is required" });
    }

    const channelCheck = isValidChannelName(channel);
    if (!channelCheck.valid) {
      return res.status(400).json({ error: channelCheck.error });
    }

    // Check if channel exists
    const exists = await accessControl.validateChannel(channel);
    if (exists) {
      return res.status(409).json({
        error: "Channel already exists",
        message: `Channel '${channel}' already exists`,
      });
    }

    await accessControl.createChannel(channel, rules || {});
    res.status(201).json({ channel, rules });
  } catch (error) {
    logger.error(`Error creating channel: ${error}`);
    res.status(500).json({ error: "Failed to create channel" });
  }
});

/**
 * Access Control Service
 *
 * This endpoint is used to grant access to a specific channel.
 *
 * @group Server API
 * @route POST /api/channels/:channel/access/:clientId
 * @param {string} req.params.channel - The channel to grant access to.
 * @param {string} req.params.clientId - The client ID to grant access to.
 * @returns {object} 200 - The message object.
 * @returns {object} 400 - The error object.
 */
apiRouter.post("/channels/:channel/access/:clientId", async (req, res) => {
  logger.debug(
    `[API] Channel access request received for channel: ${req.params.channel}, client: ${req.params.clientId}`
  );
  try {
    const { channel, clientId } = req.params;

    const channelCheck = isValidChannelName(channel);
    if (!channelCheck.valid) {
      return res.status(400).json({ error: channelCheck.error });
    }
    const clientCheck = isValidClientId(clientId);
    if (!clientCheck.valid) {
      return res.status(400).json({ error: clientCheck.error });
    }

    // First check if the channel exists
    const exists = await accessControl.validateChannel(channel);
    if (!exists) {
      return res.status(404).json({ error: "Channel not found" });
    }

    // Get the rules for the channel
    const rules = await accessControl.getChannelRules(channel);

    // Return 400 for public channels
    if (rules.isPublic === "1") {
      return res.status(400).json({ error: "Public channel" });
    }

    // Add client to channel's allowed clients
    let allowedClientIds: string[];
    try {
      const parsed: unknown = JSON.parse(rules.allowedClientIds || "[]");
      allowedClientIds = Array.isArray(parsed) ? parsed : [];
    } catch {
      allowedClientIds = [];
    }
    if (!allowedClientIds.includes(clientId)) {
      allowedClientIds.push(clientId);
      const key = redisKeys.channelRules(channel);
      await redisClient.hset(key, {
        ...rules,
        allowedClientIds: JSON.stringify(allowedClientIds),
      });
    }

    // Subscribe the client to the channel
    await subscriptionService.subscribe(clientId, channel);

    res.json({ channel, clientId, accessGranted: true });
  } catch (error) {
    logger.error(`Error granting access: ${error}`);
    res.status(500).json({ error: "Failed to grant access" });
  }
});

/**
 * Access Control Service
 *
 * This endpoint is used to revoke access to a specific channel.
 *
 * @group Server API
 * @route DELETE /api/channels/:channel/access/:clientId
 * @param {string} req.params.channel - The channel to revoke access from.
 * @param {string} req.params.clientId - The client ID to revoke access from.
 * @returns {object} 200 - The message object.
 * @returns {object} 400 - The error object.
 */
apiRouter.delete("/channels/:channel/access/:clientId", async (req, res) => {
  logger.debug(`[API] Channel deletion request received for channel: ${req.params.channel}`);
  try {
    const { channel, clientId } = req.params;

    const channelCheck = isValidChannelName(channel);
    if (!channelCheck.valid) {
      return res.status(400).json({ error: channelCheck.error });
    }
    const clientCheck = isValidClientId(clientId);
    if (!clientCheck.valid) {
      return res.status(400).json({ error: clientCheck.error });
    }

    // First check if the channel exists
    const exists = await accessControl.validateChannel(channel);
    if (!exists) {
      return res.status(404).json({ error: "Channel not found" });
    }

    // Get the rules for the channel
    const rules = await accessControl.getChannelRules(channel);

    // Return 400 for public channels
    if (rules.isPublic === "1") {
      return res.status(400).json({ error: "Public channel" });
    }
    await accessControl.revokeChannelAccess(clientId, channel);
    res.json({ channel, clientId, accessRevoked: true });
  } catch (error) {
    logger.error(`Error revoking access: ${error}`);
    res.status(500).json({ error: "Failed to revoke access" });
  }
});

// Test endpoint — only available when explicitly enabled
if (process.env.ENABLE_TEST_ENDPOINTS === "true") {
  /**
   * Access Control Service
   *
   * This endpoint is used to create a private channel.
   *
   * @group Server API
   * @route POST /api/test/private-channel
   * @param {string} req.body.clientId - The client ID to create the private channel for.
   * @returns {object} 200 - The message object.
   * @returns {object} 400 - The error object.
   */
  apiRouter.post("/test/private-channel", async (req, res) => {
    logger.debug("[API] Test private channel request received");
    try {
      const { clientId } = req.body;

      if (!clientId) {
        return res.status(400).json({ error: "Client ID is required" });
      }

      // Create private channel
      await accessControl.createChannel("private", {
        isPublic: false,
        allowedClientIds: [clientId],
        maxSubscribers: 100,
      });

      res.json({
        message: "Private channel created",
        channel: "private",
        clientId,
      });
    } catch (error) {
      logger.error("Error creating private channel:", error);
      res.status(500).json({ error: "Failed to create private channel" });
    }
  });
}

// Delete channel endpoint
apiRouter.delete("/channels/:channel", async (req, res) => {
  logger.debug(`[API] Channel deletion request received for channel: ${req.params.channel}`);
  try {
    const { channel } = req.params;

    if (!channel) {
      return res.status(400).json({ error: "Channel name is required" });
    }

    const channelCheck = isValidChannelName(channel);
    if (!channelCheck.valid) {
      return res.status(400).json({ error: channelCheck.error });
    }

    // Check if channel exists
    const key = redisKeys.channelRules(channel);
    const exists = await redisClient.exists(key);
    if (!exists) {
      return res.status(404).json({
        error: "Channel not found",
        message: `Channel '${channel}' does not exist`,
      });
    }

    // Get subscribers before deleting anything
    const subscriptionKey = redisKeys.subscription(channel);
    const notificationKey = redisKeys.notification(channel);
    const subscribers = await redisClient.smembers(subscriptionKey);

    // Pipeline all deletions into a single round-trip
    const pipeline = redisClient.pipeline();
    pipeline.del(key); // channel rules
    pipeline.del(subscriptionKey); // channel subscriber set
    pipeline.del(notificationKey); // channel notifications
    for (const clientId of subscribers) {
      pipeline.srem(redisKeys.clientSubscriptions(clientId), channel);
    }
    await pipeline.exec();

    res.status(200).json({
      message: `Channel '${channel}' deleted successfully`,
      channel,
    });
  } catch (error) {
    logger.error(`Error deleting channel: ${error}`);
    res.status(500).json({ error: "Failed to delete channel" });
  }
});

// Client Management
apiRouter.delete("/clients/:clientId", async (req, res) => {
  logger.debug(`[API] Delete client request for ID: ${req.params.clientId}`);
  try {
    const { clientId } = req.params;
    const clientCheck = isValidClientId(clientId);
    if (!clientCheck.valid) {
      return res.status(400).json({ error: clientCheck.error });
    }
    // Check if client exists
    const exists = await accessControl.validateClientId(clientId);
    if (!exists) {
      return res.status(404).json({
        error: "Client not found",
        message: `Client '${clientId}' does not exist`,
      });
    }

    // Get all channels the client is subscribed to
    const accessibleChannels = await accessControl.getAccessibleChannels(clientId);
    // Remove client from all channel subscriber lists in parallel
    await Promise.all(
      accessibleChannels.map(ch => accessControl.revokeChannelAccess(clientId, ch))
    );

    // Get all channels the client is subscribed to
    const subscribedChannels = await subscriptionService.getClientSubscriptions(clientId);
    // Remove client from all channel subscriber lists in parallel
    await Promise.all(subscribedChannels.map(ch => subscriptionService.unsubscribe(clientId, ch)));

    // Immediately disconnect WebSocket if client is currently connected
    await wsManager.disconnectClient(clientId);

    // Delete client data
    await accessControl.deleteClient(clientId);

    res.status(200).json({
      message: `Client '${clientId}' deleted successfully`,
      clientId,
      deletedSubscriptions: subscribedChannels.length,
      deletedChannels: accessibleChannels.length,
    });
  } catch (error) {
    logger.error(`Error deleting client: ${error}`);
    res.status(500).json({ error: "Failed to delete client" });
  }
});

// Mount authenticated API router
app.use("/api", apiRouter);

// Error handling middleware
app.use(errorHandler);

// Start server
const PORT = parseInt(process.env.PORT || "3000", 10);
const WS_PORT = parseInt(process.env.WS_PORT || "8080", 10);

// Start HTTP server
httpServer.listen(PORT, () => {
  logger.info(`HTTP server running on port ${PORT}`);
});

// Add WebSocket connection logging
wss.on("listening", () => {
  logger.info(`WebSocket server running on port ${WS_PORT}`);
});

// Handle WebSocket connections
wss.on("connection", async (ws, req) => {
  try {
    // Extract client ID from URL query parameters
    const protocol = req.headers["x-forwarded-proto"] === "https" ? "wss" : "ws";
    const url = new URL(req.url || "", `${protocol}://${req.headers.host}`);
    const clientId = url.searchParams.get("clientId");

    if (!clientId) {
      logger.warn("WebSocket connection attempt without client ID");
      ws.close(4000, "Client ID is required");
      return;
    }

    // Handle the connection with the client ID
    await wsManager.handleConnection(ws, clientId);
  } catch (error) {
    logger.error("Error handling WebSocket connection:", error);
    ws.close(4000, "Connection error");
  }
});

// Graceful shutdown
async function gracefulShutdown(signal: string): Promise<void> {
  logger.info(`${signal} received, shutting down gracefully`);

  try {
    await wsManager.cleanup();
    await redisClient.quit();

    httpServer.close(() => {
      logger.info("HTTP server closed");
      process.exit(0);
    });
  } catch (error) {
    logger.error("Error during graceful shutdown:", error);
    process.exit(1);
  }
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

// Initialize demo channel
async function initializeDemoChannel(): Promise<void> {
  try {
    await accessControl.createChannel("demo", {
      isPublic: true,
      maxSubscribers: 1000,
    });
    logger.debug("Demo channel initialized successfully");
  } catch (error) {
    logger.error("Failed to initialize demo channel:", error);
  }
}

// Initialize demo channel on startup (conditional based on environment variable)
// Default to true for backward compatibility - users must explicitly set to "false" to disable
const enableDemoChannel = process.env.ENABLE_DEMO_CHANNEL !== "false";
if (enableDemoChannel) {
  const reason =
    process.env.ENABLE_DEMO_CHANNEL === "true"
      ? "via ENABLE_DEMO_CHANNEL=true"
      : "(default behavior, set ENABLE_DEMO_CHANNEL=false to disable)";
  logger.debug(`Demo channel creation enabled ${reason}`);
  initializeDemoChannel().catch(error => {
    logger.error("Error during demo channel initialization:", error);
  });
} else {
  logger.debug("Demo channel creation disabled via ENABLE_DEMO_CHANNEL=false");
}
