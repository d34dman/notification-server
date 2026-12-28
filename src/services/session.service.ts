import { randomBytes, randomUUID } from "crypto";
import jwt from "jsonwebtoken";

const REMOVED_GROUP_TIME = 60 * 1000;
// A backend may have checked access just before followers were removed, and ask
// for the session afterwards. Such a session is checked again soon.
const RECHECK_TIME = 10 * 1000;
const RECHECKED_MAX_AGE = 30;

export interface Session {
  clientId: string;
  channels: string[];
  /** Lets the backend remove several clients with one call. */
  group?: string;
  /** Seconds until access has to be checked again, if sooner than usual. */
  maxAge?: number;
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
  /** Groups that were removed, and until when they are refused. */
  private readonly removedGroups = new Map<string, number>();
  /** Channels that lost their followers, and until when new ones are short. */
  private readonly rechecked = new Map<string, number>();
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
      maxAge: channels.some(channel => isActive(this.rechecked, channel))
        ? RECHECKED_MAX_AGE
        : undefined,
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
    const { clientId: id, channels, group, maxAge } = session;
    return { clientId: id, channels, group, maxAge };
  }

  public remove(clientId: string): void {
    this.pending.delete(clientId);
  }

  /**
   * Forgets the unused sessions of a group, and refuses new ones for a minute.
   *
   * The backend may be about to create one for a visitor who just logged out.
   */
  public removeGroup(group: string): void {
    remember(this.removedGroups, group, REMOVED_GROUP_TIME);
    for (const session of this.pending.values()) {
      if (session.group === group) {
        this.pending.delete(session.clientId);
      }
    }
  }

  public isRemovedGroup(group: string): boolean {
    return isActive(this.removedGroups, group);
  }

  /**
   * Forgets the unused sessions of a channel, so that access is checked again.
   */
  public removeFollowers(channel: string): void {
    remember(this.rechecked, channel, RECHECK_TIME);
    for (const session of this.pending.values()) {
      if (session.channels.includes(channel)) {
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

function isActive(entries: Map<string, number>, name: string): boolean {
  return (entries.get(name) || 0) > Date.now();
}

/** Adds an entry for some time, and forgets those that are over. */
function remember(entries: Map<string, number>, name: string, time: number): void {
  const now = Date.now();
  entries.forEach((until, other) => {
    if (until <= now) entries.delete(other);
  });
  entries.set(name, now + time);
}
