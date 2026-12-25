import { RawData, WebSocket } from "ws";
import { NotificationMessage } from "../types";
import { logger } from "../utils/logger";
import { Session, SessionService } from "./session.service";

/** Codes the server closes a connection with. */
export enum CloseCode {
  /** The first message did not hold a valid token, or came too late. */
  Unauthorized = 4001,
  /** The connection reached its maximum age. Ask for a new session. */
  Expired = 4002,
  /** The backend removed the client or its group. */
  Removed = 4003,
}

interface Connection extends Session {
  ws: WebSocket;
  isAlive: boolean;
}

const HEARTBEAT_INTERVAL = 30 * 1000;

/**
 * Holds the open WebSocket connections and delivers notifications to them.
 */
export class ConnectionManager {
  private readonly connections = new Map<string, Connection>();
  private readonly channels = new Map<string, Set<Connection>>();
  private readonly heartbeat: NodeJS.Timeout;

  /**
   * @param sessions The sessions that tokens belong to.
   * @param authTimeout Seconds a new connection has to send its token.
   * @param maxAge Seconds until a connection is closed, so that the backend
   *   checks access again when the client comes back.
   */
  constructor(
    private readonly sessions: SessionService,
    private readonly authTimeout: number,
    private readonly maxAge: number
  ) {
    this.heartbeat = setInterval(() => this.checkHeartbeats(), HEARTBEAT_INTERVAL);
  }

  public handleConnection(ws: WebSocket): void {
    const timer = setTimeout(
      () => ws.close(CloseCode.Unauthorized, "Authentication timeout"),
      this.authTimeout * 1000
    );
    ws.on("error", error => logger.debug(`[WS] Connection error: ${error.message}`));
    ws.on("close", () => clearTimeout(timer));
    // Only the first message matters. Everything a client may receive was
    // decided when the backend created the session.
    ws.once("message", data => {
      clearTimeout(timer);
      // The timeout may have started to close the connection already.
      if (ws.readyState !== WebSocket.OPEN) {
        return;
      }
      const session = this.sessions.consume(readToken(data));
      if (!session) {
        logger.debug("[WS] Refused a connection without a valid token");
        ws.close(CloseCode.Unauthorized, "Invalid token");
        return;
      }
      this.accept(ws, session);
    });
  }

  /**
   * Sends a notification to everybody who follows its channel.
   */
  public broadcast(notification: NotificationMessage): void {
    const { channel } = notification;
    const message = JSON.stringify({ type: "notification", channel, data: notification });
    const connections = this.channels.get(channel);
    connections?.forEach(({ ws }) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(message);
      }
    });
    logger.debug(`[WS] Sent a notification on ${channel} to ${connections?.size || 0} clients`);
  }

  /**
   * Closes the connection of a client and forgets its unused session.
   */
  public removeClient(clientId: string): number {
    this.sessions.remove(clientId);
    return this.closeAll([this.connections.get(clientId)]);
  }

  /**
   * Closes all connections of a group and forgets its unused sessions.
   */
  public removeGroup(group: string): number {
    this.sessions.removeGroup(group);
    return this.closeAll([...this.connections.values()].filter(c => c.group === group));
  }

  public getStats(): { totalClients: number } {
    return { totalClients: this.connections.size };
  }

  public stop(): void {
    clearInterval(this.heartbeat);
  }

  private accept(ws: WebSocket, session: Session): void {
    const connection: Connection = { ...session, ws, isAlive: true };
    this.connections.set(session.clientId, connection);
    for (const channel of session.channels) {
      const followers = this.channels.get(channel);
      if (followers) {
        followers.add(connection);
      } else {
        this.channels.set(channel, new Set([connection]));
      }
    }
    const expiry = setTimeout(
      () => this.close(connection, CloseCode.Expired, "Session expired"),
      this.maxAge * 1000
    );
    ws.on("pong", () => (connection.isAlive = true));
    ws.on("close", () => {
      clearTimeout(expiry);
      this.forget(connection);
    });
    ws.send(
      JSON.stringify({ type: "connected", channels: session.channels, expiresIn: this.maxAge })
    );
    logger.debug(`[WS] Client connected: ${session.clientId}`);
  }

  private closeAll(connections: (Connection | undefined)[]): number {
    let count = 0;
    for (const connection of connections) {
      if (connection) {
        this.close(connection, CloseCode.Removed, "Session removed");
        count++;
      }
    }
    return count;
  }

  /**
   * Stops delivery at once. The close handshake may take a moment longer.
   */
  private close(connection: Connection, code: CloseCode, reason: string): void {
    this.forget(connection);
    connection.ws.close(code, reason);
  }

  private forget(connection: Connection): void {
    this.connections.delete(connection.clientId);
    for (const channel of connection.channels) {
      const followers = this.channels.get(channel);
      followers?.delete(connection);
      if (followers?.size === 0) {
        this.channels.delete(channel);
      }
    }
  }

  /**
   * Drops connections that did not answer the last ping.
   */
  private checkHeartbeats(): void {
    for (const connection of this.connections.values()) {
      if (!connection.isAlive) {
        logger.debug(`[WS] Client ${connection.clientId} failed heartbeat, terminating`);
        connection.ws.terminate();
        continue;
      }
      connection.isAlive = false;
      connection.ws.ping();
    }
  }
}

function readToken(data: RawData): unknown {
  try {
    const message = JSON.parse(data.toString());
    return message?.type === "auth" ? message.token : undefined;
  } catch {
    return undefined;
  }
}
