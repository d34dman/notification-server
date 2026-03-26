import { WebSocket } from "ws";
import { Redis } from "ioredis";
import { logger } from "../utils/logger";
import { isValidChannelName } from "../utils/validation";
import { AccessControlService } from "./access-control.service";
import { NotificationService } from "./notification.service";
import { SubscriptionService } from "./subscription.service";

interface WebSocketClient {
  ws: WebSocket;
  clientId: string;
  subscribedChannels: Set<string>;
  lastValidation: number;
  messageCount: number;
  messageWindowStart: number;
  isAlive: boolean;
}

export class WebSocketManager {
  private clients: Map<string, WebSocketClient> = new Map();
  private wsToClientId: Map<WebSocket, string> = new Map();
  private readonly redis: Redis;
  private readonly accessControl: AccessControlService;
  private readonly notificationService: NotificationService;
  private readonly subscriptionService: SubscriptionService;
  private readonly validationInterval: number = 5 * 60 * 1000; // 5 minutes
  private validationTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly HEARTBEAT_INTERVAL = 30 * 1000; // 30 seconds
  private readonly VALIDATION_BATCH_SIZE = parseInt(process.env.WS_VALIDATION_BATCH_SIZE || "50"); // Process validations in larger batches for better performance

  constructor(
    redis: Redis,
    accessControl: AccessControlService,
    notificationService: NotificationService,
    subscriptionService: SubscriptionService
  ) {
    logger.debug(
      `[WS] WebSocketManager initialized with batch size: ${this.VALIDATION_BATCH_SIZE}`
    );
    this.redis = redis;
    this.accessControl = accessControl;
    this.notificationService = notificationService;
    this.subscriptionService = subscriptionService;
    this.startGlobalValidationTimer();
    this.startHeartbeat();
  }

  /**
   * Handles new WebSocket connections
   * @param ws WebSocket connection
   * @param clientId Client ID from query parameters
   */
  public async handleConnection(ws: WebSocket, clientId: string): Promise<void> {
    logger.debug("[WS] Handling new WebSocket connection");
    try {
      // Validate client ID BEFORE creating any client record
      const isValid = await this.accessControl.validateClientId(clientId);
      if (!isValid) {
        logger.warn(`Invalid client ID: ${clientId}`);
        ws.close(4001, "Invalid client ID");
        // Ensure WebSocket is properly cleaned up
        if (ws.readyState === WebSocket.OPEN) {
          ws.terminate();
        }
        return;
      }

      // Check if client is already connected (prevent duplicate connections)
      const existingClient = this.clients.get(clientId);
      if (existingClient) {
        logger.warn(`Client ${clientId} already connected, closing existing connection`);
        existingClient.ws.close(4002, "Duplicate connection");
        this.wsToClientId.delete(existingClient.ws);
        this.clients.delete(clientId);
      }

      // Create client record with validation timestamp
      const client: WebSocketClient = {
        ws,
        clientId,
        subscribedChannels: new Set(),
        lastValidation: Date.now(),
        messageCount: 0,
        messageWindowStart: Date.now(),
        isAlive: true,
      };

      // Store client
      this.clients.set(clientId, client);
      this.wsToClientId.set(ws, clientId);

      // Send connection confirmation
      ws.send(
        JSON.stringify({
          type: "connection",
          clientId,
          message: "Connected successfully",
        })
      );

      logger.debug(`Client connected: ${clientId}`);

      // Set up pong handler for heartbeat
      ws.on("pong", () => {
        const c = this.clients.get(clientId);
        if (c) c.isAlive = true;
      });

      // Set up message handler
      ws.on("message", (message: string) => this.handleMessage(ws, message));

      // Set up close handler with proper error handling
      ws.on("close", (code: number, reason: Buffer) => {
        logger.debug(
          `[WS] WebSocket closed for client ${clientId} with code ${code}: ${reason.toString()}`
        );
        this.handleClientDisconnect(clientId);
      });

      // Set up error handler to prevent unhandled errors
      ws.on("error", (error: Error) => {
        logger.error(`[WS] WebSocket error for client ${clientId}:`, error);
        this.handleClientDisconnect(clientId);
      });
    } catch (error) {
      logger.error(`Connection error: ${error}`);
      ws.close(4000, "Connection error");
      // Ensure WebSocket is properly cleaned up
      if (ws.readyState === WebSocket.OPEN) {
        ws.terminate();
      }
    }
  }

  /**
   * Starts a heartbeat timer that pings all clients periodically.
   * Clients that don't respond with a pong are terminated.
   */
  private startHeartbeat(): void {
    logger.debug("[WS] Starting heartbeat timer");
    this.heartbeatTimer = setInterval(() => {
      for (const [clientId, client] of this.clients) {
        if (!client.isAlive) {
          logger.debug(`[WS] Client ${clientId} failed heartbeat, terminating`);
          client.ws.terminate();
          void this.handleClientDisconnect(clientId);
          continue;
        }
        client.isAlive = false;
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.ping();
        }
      }
    }, this.HEARTBEAT_INTERVAL);
  }

  /**
   * Starts a global validation timer that processes all clients in batches
   * This prevents the N timers problem and reduces Redis load
   */
  private startGlobalValidationTimer(): void {
    logger.debug("[WS] Starting global validation timer");
    this.validationTimer = setInterval(async () => {
      await this.validateAllClients();
    }, this.validationInterval);
  }

  /**
   * Validates all connected clients in batches to prevent overwhelming Redis
   */
  private async validateAllClients(): Promise<void> {
    const clientIds = Array.from(this.clients.keys());
    if (clientIds.length === 0) {
      logger.debug("[WS] No clients to validate");
      return;
    }

    logger.debug(
      `[WS] Validating ${clientIds.length} clients in batches of ${this.VALIDATION_BATCH_SIZE}`
    );

    // Process clients in batches to avoid overwhelming Redis
    for (let i = 0; i < clientIds.length; i += this.VALIDATION_BATCH_SIZE) {
      const batch = clientIds.slice(i, i + this.VALIDATION_BATCH_SIZE);

      // Process batch with small delay to not overwhelm the event loop
      await new Promise(resolve => setTimeout(resolve, 25));

      // Use Promise.allSettled to ensure one failed validation doesn't stop others
      const results = await Promise.allSettled(
        batch.map(clientId => this.validateSingleClient(clientId))
      );

      // Log any validation failures for debugging
      results.forEach((result, index) => {
        if (result.status === "rejected") {
          logger.error(`[WS] Validation failed for client ${batch[index]}:`, result.reason);
        }
      });
    }

    logger.debug(`[WS] Validation cycle completed for ${clientIds.length} clients`);
  }

  /**
   * Validates a single client
   * @param clientId Client ID to validate
   */
  private async validateSingleClient(clientId: string): Promise<void> {
    try {
      const client = this.clients.get(clientId);
      if (!client) {
        return;
      }

      const isValid = await this.accessControl.validateClientId(clientId);
      if (!isValid) {
        logger.warn(`Client ID validation failed: ${clientId}`);
        client.ws.close(4001, "Client ID validation failed");
        this.handleClientDisconnect(clientId);
      } else {
        client.lastValidation = Date.now();
      }
    } catch (error) {
      logger.error(`Validation error for client ${clientId}:`, error);
    }
  }

  /**
   * Handles incoming WebSocket messages
   * @param ws WebSocket connection
   * @param message Raw message string
   */
  private async handleMessage(ws: WebSocket, message: string): Promise<void> {
    logger.debug("[WS] Processing WebSocket message");
    try {
      const data = JSON.parse(message);
      const client = this.getClientByWebSocket(ws);

      if (!client) {
        logger.warn("Received message from unknown client");
        return;
      }

      // Per-client message throttling (60 messages per minute)
      const now = Date.now();
      if (now - client.messageWindowStart > 60000) {
        client.messageCount = 0;
        client.messageWindowStart = now;
      }
      client.messageCount++;
      if (client.messageCount > 60) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "error", message: "Rate limit exceeded" }));
        }
        return;
      }

      // Validate client ID only if the last validation is stale (older than the validation interval).
      // This avoids a Redis round-trip on every message while still catching expired clients promptly.
      if (Date.now() - client.lastValidation > this.validationInterval) {
        const isValid = await this.accessControl.validateClientId(client.clientId);
        if (!isValid) {
          logger.warn(`Expired client ID detected during message handling: ${client.clientId}`);
          ws.close(4001, "Invalid client ID");
          return;
        }
        client.lastValidation = Date.now();
      }

      logger.debug("Received WebSocket message:", { data, clientId: client.clientId });

      // Handle both "subscription" and direct "subscribe"/"unsubscribe" message types
      if (
        data.type === "subscription" ||
        data.type === "subscribe" ||
        data.type === "unsubscribe"
      ) {
        const action = data.type === "subscription" ? data.action : data.type;
        const channel = data.channel;

        // Validate channel name before processing
        if (!channel || !isValidChannelName(channel).valid) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "error", message: "Invalid channel name" }));
          }
          return;
        }

        logger.debug("[WS] Processing subscription request");

        await this.handleSubscription(client, {
          action,
          channel,
        });
      } else {
        logger.warn(`Unknown message type: ${data.type}`, { data });
      }
    } catch (error) {
      logger.error(`Message handling error: ${error}`);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: "error",
            message: "Invalid message format",
          })
        );
      }
    }
  }

  /**
   * Handles subscription requests
   * @param client WebSocket client
   * @param data Subscription request data
   */
  private async handleSubscription(
    client: WebSocketClient,
    data: { action: string; channel: string }
  ): Promise<void> {
    logger.debug("[WS] Processing subscription request");
    const { action, channel } = data;

    try {
      logger.debug("Checking channel access:", { clientId: client.clientId, channel });

      // Check channel access
      const hasAccess = await this.accessControl.hasChannelAccess(client.clientId, channel);
      logger.debug("Channel access check result:", {
        hasAccess,
        clientId: client.clientId,
        channel,
      });

      if (!hasAccess) {
        client.ws.send(
          JSON.stringify({
            type: "error",
            message: `Access denied to channel: ${channel}`,
          })
        );
        return;
      }

      if (action === "subscribe") {
        // Enforce maxSubscribers limit
        const rules = await this.accessControl.getChannelRules(channel);
        const maxSubs = parseInt(rules.maxSubscribers || "0", 10);
        if (maxSubs > 0) {
          const subscribers = await this.subscriptionService.getChannelSubscribers(channel);
          if (subscribers.length >= maxSubs && !subscribers.includes(client.clientId)) {
            client.ws.send(
              JSON.stringify({ type: "error", message: "Channel subscriber limit reached" })
            );
            return;
          }
        }
        await this.subscribeToChannel(client, channel);
      } else if (action === "unsubscribe") {
        await this.unsubscribeFromChannel(client, channel);
      }
    } catch (error) {
      logger.error(`Subscription error: ${error}`);
      client.ws.send(
        JSON.stringify({
          type: "error",
          message: "Subscription error",
        })
      );
    }
  }

  /**
   * Subscribes a client to a channel
   * @param client WebSocket client
   * @param channel Channel name
   */
  private async subscribeToChannel(client: WebSocketClient, channel: string): Promise<void> {
    logger.debug("[WS] Subscribing client to channel");
    try {
      // Use subscription service to manage subscriptions
      await this.subscriptionService.subscribe(client.clientId, channel);

      // Update local state
      client.subscribedChannels.add(channel);

      client.ws.send(
        JSON.stringify({
          type: "subscription",
          action: "subscribed",
          channel,
        })
      );

      logger.debug(`Client ${client.clientId} subscribed to channel ${channel}`);
    } catch (error) {
      logger.error(`Error subscribing client ${client.clientId} to channel ${channel}:`, error);
      client.ws.send(
        JSON.stringify({
          type: "error",
          message: "Failed to subscribe to channel",
        })
      );
    }
  }

  /**
   * Unsubscribes a client from a channel
   * @param client WebSocket client
   * @param channel Channel name
   */
  private async unsubscribeFromChannel(client: WebSocketClient, channel: string): Promise<void> {
    logger.debug("[WS] Unsubscribing client from channel");
    try {
      // Use subscription service to manage subscriptions
      await this.subscriptionService.unsubscribe(client.clientId, channel);

      // Update local state
      client.subscribedChannels.delete(channel);

      client.ws.send(
        JSON.stringify({
          type: "subscription",
          action: "unsubscribed",
          channel,
        })
      );

      logger.debug(`Client ${client.clientId} unsubscribed from channel ${channel}`);
    } catch (error) {
      logger.error(`Error unsubscribing client ${client.clientId} from channel ${channel}:`, error);
      client.ws.send(
        JSON.stringify({
          type: "error",
          message: "Failed to unsubscribe from channel",
        })
      );
    }
  }

  /**
   * Handles client disconnection
   * @param clientId Client ID
   */
  private async handleClientDisconnect(clientId: string): Promise<void> {
    logger.debug("[WS] Handling client disconnect");
    const client = this.clients.get(clientId);
    if (!client) {
      logger.debug(`[WS] Client ${clientId} not found in clients map during disconnect`);
      return;
    }

    try {
      // Unsubscribe from all channels using subscription service
      const channelsToUnsubscribe = Array.from(client.subscribedChannels);
      logger.debug(
        `[WS] Unsubscribing client ${clientId} from ${channelsToUnsubscribe.length} channels`
      );

      // Unsubscribe from all channels in parallel
      const results = await Promise.allSettled(
        channelsToUnsubscribe.map(channel =>
          this.subscriptionService.unsubscribe(clientId, channel)
        )
      );
      for (let i = 0; i < results.length; i++) {
        if (results[i].status === "rejected") {
          logger.error(
            `Error unsubscribing client ${clientId} from channel ${channelsToUnsubscribe[i]}:`,
            (results[i] as PromiseRejectedResult).reason
          );
        }
      }

      // Clear the subscribed channels set to release memory
      client.subscribedChannels.clear();

      // Ensure WebSocket is properly closed
      if (client.ws && client.ws.readyState === WebSocket.OPEN) {
        client.ws.terminate();
      }

      // Remove client from local state
      this.wsToClientId.delete(client.ws);
      this.clients.delete(clientId);
      logger.debug(`Client disconnected and cleaned up: ${clientId}`);
    } catch (error) {
      logger.error(`Error handling client disconnect for ${clientId}:`, error);
      // Force cleanup even if there's an error
      if (client) this.wsToClientId.delete(client.ws);
      this.clients.delete(clientId);
    }
  }

  /**
   * Gets client by WebSocket instance
   * @param ws WebSocket instance
   * @returns WebSocket client or undefined
   */
  private getClientByWebSocket(ws: WebSocket): WebSocketClient | undefined {
    logger.debug("[WS] Retrieving client by WebSocket");
    const clientId = this.wsToClientId.get(ws);
    return clientId ? this.clients.get(clientId) : undefined;
  }

  /**
   * Broadcasts a notification to all subscribers of a channel
   * @param channel Channel name
   * @param notification Notification data
   */
  public async broadcastNotification(channel: string, notification: unknown): Promise<void> {
    logger.debug(`[WS] Broadcasting notification to channel ${channel}`);
    try {
      const subscribers = await this.subscriptionService.getChannelSubscribers(channel);
      logger.debug(`[WS] Found subscribers for channel: ${subscribers.length}`);
      const totalClients = subscribers.length;

      // Pre-serialize the message once for all recipients
      const message = JSON.stringify({
        type: "notification",
        channel,
        data: notification,
      });

      let successClients = 0;
      const disconnectedClients: string[] = [];
      const revokedClients: string[] = [];

      // Batch access checks for all subscribers at once
      const accessResults = await Promise.allSettled(
        subscribers.map(clientId => this.accessControl.hasChannelAccess(clientId, channel))
      );

      for (let i = 0; i < subscribers.length; i++) {
        const clientId = subscribers[i];
        try {
          // Check access result from batch
          const accessResult = accessResults[i];
          if (accessResult.status === "rejected" || !accessResult.value) {
            revokedClients.push(clientId);
            continue;
          }

          const client = this.clients.get(clientId);
          if (!client) {
            // Client not found locally — skip rather than unsubscribe,
            // giving the client a chance to reconnect
            continue;
          }

          if (client.ws.readyState === WebSocket.CLOSED) {
            disconnectedClients.push(clientId);
            continue;
          }

          if (client.ws.readyState === WebSocket.OPEN) {
            try {
              client.ws.send(message);
              successClients++;
            } catch (error) {
              logger.error(`[WS] Error sending notification to client ${clientId}:`, error);
              disconnectedClients.push(clientId);
            }
          }
        } catch (error) {
          logger.warn(`Error sending notification to client ${clientId}:`, error);
          this.clients.delete(clientId);
        }
      }

      // Handle cleanup asynchronously after broadcast completes
      if (revokedClients.length > 0) {
        void Promise.allSettled(
          revokedClients.map(clientId => this.subscriptionService.unsubscribe(clientId, channel))
        ).catch(error => logger.error("[WS] Error cleaning up revoked clients:", error));
      }
      if (disconnectedClients.length > 0) {
        void Promise.allSettled(
          disconnectedClients.map(clientId => this.handleClientDisconnect(clientId))
        ).catch(error => logger.error("[WS] Error cleaning up disconnected clients:", error));
      }

      logger.debug(
        `[WS] Broadcasting notification to channel ${channel} completed for ${successClients} clients out of ${totalClients} total clients`
      );
    } catch (error) {
      logger.error(`Error broadcasting notification to channel ${channel}:`, error);
    }
  }

  /**
   * Cleanup method to stop validation timer and close all connections
   */
  public async cleanup(): Promise<void> {
    logger.debug("[WS] Starting WebSocket manager cleanup");

    // Stop timers first
    if (this.validationTimer) {
      clearInterval(this.validationTimer);
      this.validationTimer = null;
      logger.debug("[WS] Global validation timer stopped");
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      logger.debug("[WS] Heartbeat timer stopped");
    }

    // Close all client connections
    const clientIds = Array.from(this.clients.keys());
    logger.debug(`[WS] Cleaning up ${clientIds.length} active connections`);

    for (const clientId of clientIds) {
      try {
        await this.handleClientDisconnect(clientId);
      } catch (error) {
        logger.error(`[WS] Error during cleanup of client ${clientId}:`, error);
      }
    }

    // Clear the clients maps completely
    this.clients.clear();
    this.wsToClientId.clear();
    logger.debug("[WS] WebSocket manager cleanup completed");
  }

  /**
   * Immediately disconnects a client by ID.
   * Use when a client is deleted/revoked via the HTTP API to prevent stale sessions.
   */
  public async disconnectClient(clientId: string): Promise<void> {
    const client = this.clients.get(clientId);
    if (!client) return;

    logger.debug(`[WS] Force-disconnecting client ${clientId}`);
    client.ws.close(4003, "Client session revoked");
    await this.handleClientDisconnect(clientId);
  }

  /**
   * Get current connection statistics for monitoring
   */
  public getConnectionStats(): {
    totalClients: number;
    validationBatchSize: number;
    validationInterval: number;
  } {
    return {
      totalClients: this.clients.size,
      validationBatchSize: this.VALIDATION_BATCH_SIZE,
      validationInterval: this.validationInterval,
    };
  }
}
