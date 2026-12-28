import { RawData, WebSocket } from "ws";
import { NotificationMessage } from "../types";
import { logger } from "../utils/logger";
import { MessageLog } from "./message-log.service";
import { RecheckTarget, Session, SessionService } from "./session.service";

/** Codes the server closes a connection with. */
export enum CloseCode {
  /** The first message did not hold a valid token, or came too late. */
  Unauthorized = 4001,
  /** The connection reached its maximum age. Ask for a new session. */
  Expired = 4002,
  /** The backend removed the client or its group, or wants to check access again. */
  Removed = 4003,
}

interface Connection extends Session {
  ws: WebSocket;
  isAlive: boolean;
}

// How long a refused client may take to close the connection.
const REFUSED_GRACE_TIME = 1000;
// How many clients come back per second after a recheck, and the most seconds
// that they take. The message log has to reach further back.
const RETURNS_PER_SECOND = 50;
const MAX_RETURN_TIME = 60;

/**
 * Holds the open WebSocket connections and delivers notifications to them.
 */
export class ConnectionManager {
  private readonly connections = new Map<string, Connection>();
  private readonly channels = new Map<string, Set<Connection>>();
  private readonly pending = new Set<WebSocket>();
  private readonly addresses = new Map<string, number>();
  private readonly log = new MessageLog();
  /** When all clients of earlier rechecks are back. */
  private returnsUntil = 0;
  private readonly heartbeat: NodeJS.Timeout;

  /**
   * @param sessions The sessions that tokens belong to.
   * @param authTimeout Seconds a new connection has to send its token.
   * @param maxAge Seconds until a connection is closed, so that the backend
   *   checks access again when the client comes back.
   * @param heartbeatInterval Seconds between two checks for dead connections.
   */
  constructor(
    private readonly sessions: SessionService,
    private readonly authTimeout: number,
    private readonly maxAge: number,
    heartbeatInterval: number
  ) {
    this.heartbeat = setInterval(() => this.checkHeartbeats(), heartbeatInterval * 1000);
  }

  /**
   * @param address Whom the connection counts for, see countConnections().
   */
  public handleConnection(ws: WebSocket, address: string): void {
    this.pending.add(ws);
    this.addresses.set(address, this.countConnections(address) + 1);
    ws.on("close", () => {
      const count = this.countConnections(address) - 1;
      if (count > 0) {
        this.addresses.set(address, count);
      } else {
        this.addresses.delete(address);
      }
    });
    let timer: NodeJS.Timeout;
    const refuse = (reason: string) => {
      ws.close(CloseCode.Unauthorized, reason);
      timer = setTimeout(() => ws.terminate(), REFUSED_GRACE_TIME);
    };
    timer = setTimeout(() => refuse("Authentication timeout"), this.authTimeout * 1000);
    ws.on("error", error => logger.debug(`[WS] Connection error: ${error.message}`));
    ws.on("close", () => {
      clearTimeout(timer);
      this.pending.delete(ws);
    });
    // Only the first message matters. Everything a client may receive was
    // decided when the backend created the session.
    ws.once("message", data => {
      // The timeout may have started to close the connection already.
      if (ws.readyState !== WebSocket.OPEN) {
        return;
      }
      clearTimeout(timer);
      const { token, cursor } = readAuth(data);
      const session = this.sessions.consume(token);
      if (!session) {
        logger.debug("[WS] Refused a connection without a valid token");
        refuse("Invalid token");
        return;
      }
      this.pending.delete(ws);
      try {
        this.accept(ws, session, cursor);
      } catch (error) {
        // Whatever a client sends, the others must not notice.
        logger.error(`[WS] Could not accept a client: ${error}`);
        ws.terminate();
      }
    });
  }

  /**
   * Returns the number of open connections of an address, with or without a token.
   */
  public countConnections(address: string): number {
    return this.addresses.get(address) || 0;
  }

  /**
   * Sends a notification to everybody who follows its channel.
   */
  public broadcast(notification: NotificationMessage): void {
    const { channel } = notification;
    const message = this.log.add(notification);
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

  /**
   * Closes all connections of a channel or user, so that the backend checks
   * their access again.
   *
   * Clients are told how many seconds they may take to come back, because the
   * backend could not handle all of them at once.
   */
  public recheck(target: RecheckTarget): number {
    this.sessions.recheck(target);
    const connections =
      "channel" in target
        ? [...(this.channels.get(target.channel) ?? [])]
        : [...this.connections.values()].filter(c => c.user === target.user);
    // Several rechecks in a row share the time, for example of all projects of a
    // user.
    const now = Date.now();
    this.returnsUntil = Math.min(
      Math.max(now, this.returnsUntil) + (connections.length / RETURNS_PER_SECOND) * 1000,
      now + MAX_RETURN_TIME * 1000
    );
    const within = Math.ceil((this.returnsUntil - now) / 1000);
    const message = JSON.stringify({ type: "recheck", within });
    connections.forEach(({ ws }) => ws.send(message));
    return this.closeAll(connections);
  }

  public getStats(): { totalClients: number; pendingClients: number } {
    return { totalClients: this.connections.size, pendingClients: this.pending.size };
  }

  public stop(): void {
    clearInterval(this.heartbeat);
  }

  private accept(ws: WebSocket, session: Session, cursor: unknown): void {
    const maxAge = Math.min(session.maxAge ?? this.maxAge, this.maxAge);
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
      maxAge * 1000
    );
    ws.on("pong", () => (connection.isAlive = true));
    ws.on("close", () => {
      clearTimeout(expiry);
      this.forget(connection);
    });
    const missed = this.log.getMissed(cursor, session.channels);
    ws.send(
      JSON.stringify({
        type: "connected",
        channels: session.channels,
        expiresIn: maxAge,
        resumed: !!missed,
        // The missed messages move it forward. If the connection breaks before
        // they arrive, the client asks for them again.
        cursor: missed ? cursor : this.log.cursor,
      })
    );
    missed?.forEach(message => ws.send(message));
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
      // Browsers hide the ping above from scripts. This one lets a page notice
      // that its connection is dead.
      connection.ws.send(JSON.stringify({ type: "ping", cursor: this.log.cursor }));
    }
  }
}

function readAuth(data: RawData): { token?: unknown; cursor?: unknown } {
  try {
    const message = JSON.parse(data.toString());
    return message?.type === "auth" ? message : {};
  } catch {
    return {};
  }
}
