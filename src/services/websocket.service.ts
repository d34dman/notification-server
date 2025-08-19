import { WebSocket } from "ws";
import { Redis } from "ioredis";
import { logger } from "../utils/logger";
import { AccessControlService } from "./access-control.service";
import { NotificationService } from "./notification.service";
import { SubscriptionService } from "./subscription.service";

interface WebSocketClient {
  ws: WebSocket;
  clientId: string;
  subscribedChannels: Set<string>;
  lastValidation: number;
}

export class WebSocketManager {
  private clients: Map<string, WebSocketClient> = new Map();
  private readonly redis: Redis;
  private readonly accessControl: AccessControlService;
  private readonly notificationService: NotificationService;
  private readonly subscriptionService: SubscriptionService;
  private readonly validationInterval: number = 5 * 60 * 1000; // 5 minutes
  private validationTimer: NodeJS.Timeout | null = null;
  private readonly VALIDATION_BATCH_SIZE = parseInt(process.env.WS_VALIDATION_BATCH_SIZE || "50"); // Process validations in larger batches for better performance

  constructor(
    redis: Redis,
    accessControl: AccessControlService,
    notificationService: NotificationService,
    subscriptionService: SubscriptionService
  ) {
    logger.debug(`[WS] WebSocketManager initialized with batch size: ${this.VALIDATION_BATCH_SIZE}`);
    this.redis = redis;
    this.accessControl = accessControl;
    this.notificationService = notificationService;
    this.subscriptionService = subscriptionService;
    this.startGlobalValidationTimer();
  }

  /**
   * Handles new WebSocket connections
   * @param ws WebSocket connection
   * @param clientId Client ID from query parameters
   */
  public async handleConnection(ws: WebSocket, clientId: string): Promise<void> {
    logger.debug("[WS] Handling new WebSocket connection");
    try {
      // Validate client ID
      const isValid = await this.accessControl.validateClientId(clientId);
      if (!isValid) {
        logger.warn(`Invalid client ID: ${clientId}`);
        ws.close(4001, "Invalid client ID");
        return;
      }

      // Create client record with validation timestamp
      const client: WebSocketClient = {
        ws,
        clientId,
        subscribedChannels: new Set(),
        lastValidation: Date.now(),
      };

      // Store client
      this.clients.set(clientId, client);

      // Send connection confirmation
      ws.send(
        JSON.stringify({
          type: "connection",
          clientId,
          message: "Connected successfully",
        })
      );

      logger.info(`Client connected: ${clientId}`);

      // Set up message handler
      ws.on("message", (message: string) => this.handleMessage(ws, message));

      // Set up close handler
      ws.on("close", () => this.handleClientDisconnect(clientId));
    } catch (error) {
      logger.error(`Connection error: ${error}`);
      ws.close(4000, "Connection error");
    }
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
      return;
    }

    logger.debug(`[WS] Validating ${clientIds.length} clients in batches`);

    // Process clients in batches to avoid overwhelming Redis
    for (let i = 0; i < clientIds.length; i += this.VALIDATION_BATCH_SIZE) {
      const batch = clientIds.slice(i, i + this.VALIDATION_BATCH_SIZE);
      
      // Process batch with small delay to not overwhelm the event loop
      await new Promise(resolve => setTimeout(resolve, 25));
      
      await Promise.allSettled(
        batch.map(clientId => this.validateSingleClient(clientId))
      );
    }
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

      // Validate client ID before processing message
      const isValid = await this.accessControl.validateClientId(client.clientId);
      if (!isValid) {
        logger.warn(`Invalid client ID during message handling: ${client.clientId}`);
        ws.close(4001, "Invalid client ID");
        return;
      }

      client.lastValidation = Date.now();
      logger.debug("Received WebSocket message:", { data, clientId: client.clientId });

      // Handle both "subscription" and direct "subscribe"/"unsubscribe" message types
      if (
        data.type === "subscription" ||
        data.type === "subscribe" ||
        data.type === "unsubscribe"
      ) {
        const action = data.type === "subscription" ? data.action : data.type;
        const channel = data.channel;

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

      logger.info(`Client ${client.clientId} subscribed to channel ${channel}`);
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

      logger.info(`Client ${client.clientId} unsubscribed from channel ${channel}`);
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
    if (!client) return;

    try {
      // Unsubscribe from all channels using subscription service
      for (const channel of client.subscribedChannels) {
        await this.subscriptionService.unsubscribe(clientId, channel);
      }

      // Remove client from local state
      this.clients.delete(clientId);
      logger.info(`Client disconnected: ${clientId}`);
    } catch (error) {
      logger.error(`Error handling client disconnect for ${clientId}:`, error);
    }
  }

  /**
   * Gets client by WebSocket instance
   * @param ws WebSocket instance
   * @returns WebSocket client or undefined
   */
  private getClientByWebSocket(ws: WebSocket): WebSocketClient | undefined {
    logger.debug("[WS] Retrieving client by WebSocket");
    for (const client of this.clients.values()) {
      if (client.ws === ws) {
        return client;
      }
    }
    return undefined;
  }

  /**
   * Broadcasts a notification to all subscribers of a channel
   * @param channel Channel name
   * @param notification Notification data
   */
  public async broadcastNotification(channel: string, notification: unknown): Promise<void> {
    logger.debug("[WS] Broadcasting notification to channel");
    try {
      const subscribers = await this.subscriptionService.getChannelSubscribers(channel);
      logger.debug(`[WS] Found subscribers for channel: ${subscribers.length}`);
      for (const clientId of subscribers) {
        try {
          // Check if client still has access to the channel
          const hasAccess = await this.accessControl.hasChannelAccess(clientId, channel);
          if (!hasAccess) {
            logger.debug("[WS] Unsubscribing client from channel");
            // Remove client from subscribers if they no longer have access
            await this.subscriptionService.unsubscribe(clientId, channel);
            logger.warn(
              `Removed client ${clientId} from channel ${channel} subscribers due to revoked access`
            );
            continue;
          }

          const client = this.clients.get(clientId);
          if (client && client.ws.readyState === WebSocket.CLOSED) {
            // In case client is not connected, we should remove it from list of clients.
            // TODO: Check if this is ok to do so. Ensure reconnection is possible.
            logger.debug(`[WS] Removing client ${clientId} from clients list because it is closed`);
            this.clients.delete(clientId);
          }
          else if (client && client.ws.readyState === WebSocket.OPEN) {
            logger.debug(`[WS] Sending notification to client: ${clientId}`);
            client.ws.send(
              JSON.stringify({
                type: "notification",
                channel,
                data: notification,
              })
              );
          }
        } catch (error) {
          logger.warn(`Error sending notification to client ${clientId}:`, error);
          // Remove client from clients list
          logger.debug(`[WS] Removing client ${clientId} from clients list`);
          this.clients.delete(clientId);
        }
      }
    } catch (error) {
      logger.error(`Error broadcasting notification to channel ${channel}:`, error);
    }
  }

  /**
   * Cleanup method to stop validation timer
   */
  public cleanup(): void {
    if (this.validationTimer) {
      clearInterval(this.validationTimer);
      this.validationTimer = null;
      logger.debug("[WS] Global validation timer stopped");
    }
  }
}
