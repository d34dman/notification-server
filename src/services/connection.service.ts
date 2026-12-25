import { WebSocket } from "ws";
import { NotificationMessage } from "../types";

/**
 * Holds the open WebSocket connections.
 *
 * Connections need a session, which the next change adds. Until then every
 * connection is refused.
 */
export class ConnectionManager {
  public handleConnection(ws: WebSocket): void {
    ws.close(4001, "Authentication required");
  }

  public broadcast(_notification: NotificationMessage): void {}

  public getStats(): { totalClients: number } {
    return { totalClients: 0 };
  }

  public stop(): void {}
}
