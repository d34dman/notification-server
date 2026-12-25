import { randomBytes, randomUUID } from "crypto";
import jwt from "jsonwebtoken";

export interface Session {
  clientId: string;
  channels: string[];
  /** Lets the backend remove several clients with one call. */
  group?: string;
}

/**
 * Hands out short-lived tokens that open one WebSocket connection each.
 *
 * Sessions wait here until their token is used or expires. They live in memory
 * and are signed with a random secret, so a restart invalidates unused tokens.
 * Clients have to ask for a new one after a restart anyway.
 */
export class SessionService {
  private readonly secret = randomBytes(32);
  private readonly pending = new Map<string, Session & { expiresAt: number }>();

  /**
   * @param tokenTtl Seconds a token stays valid.
   */
  constructor(private readonly tokenTtl: number) {}

  public create(
    channels: string[],
    group?: string
  ): { clientId: string; token: string; expiresIn: number } {
    this.removeExpired();
    const clientId = randomUUID();
    this.pending.set(clientId, {
      clientId,
      channels: [...new Set(channels)],
      group,
      expiresAt: Date.now() + this.tokenTtl * 1000,
    });
    const token = jwt.sign({}, this.secret, { subject: clientId, expiresIn: this.tokenTtl });
    return { clientId, token, expiresIn: this.tokenTtl };
  }

  /**
   * Returns the session of a valid token. Each token works only once.
   */
  public consume(token: unknown): Session | undefined {
    if (typeof token !== "string") {
      return undefined;
    }
    let clientId: string | undefined;
    try {
      clientId = jwt.verify(token, this.secret, { algorithms: ["HS256"] }).sub?.toString();
    } catch {
      return undefined;
    }
    const session = this.pending.get(clientId || "");
    if (!session) {
      return undefined;
    }
    this.pending.delete(session.clientId);
    return { clientId: session.clientId, channels: session.channels, group: session.group };
  }

  public remove(clientId: string): void {
    this.pending.delete(clientId);
  }

  public removeGroup(group: string): void {
    for (const session of this.pending.values()) {
      if (session.group === group) {
        this.pending.delete(session.clientId);
      }
    }
  }

  public get size(): number {
    return this.pending.size;
  }

  private removeExpired(): void {
    // The oldest sessions come first, because all have the same lifetime.
    for (const session of this.pending.values()) {
      if (session.expiresAt > Date.now()) {
        break;
      }
      this.pending.delete(session.clientId);
    }
  }
}
