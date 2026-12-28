import { randomBytes, randomUUID } from "crypto";
import jwt from "jsonwebtoken";

const REMOVED_GROUP_TIME = 60 * 1000;
// A backend may have checked access just before a recheck, and ask for the
// session afterwards. Such a session is refused if the backend tells when it
// checked, and otherwise short.
const RECHECK_MEMORY = 60 * 1000;
const RECHECK_TIME = 10 * 1000;
const RECHECKED_MAX_AGE = 30;
// How long the request of a backend may take to arrive.
const TRANSIT_TIME = 1000;

export interface Session {
  clientId: string;
  channels: string[];
  /** Lets the backend remove several clients with one call. */
  group?: string;
  /** Whose access to check again when it changes. */
  user?: string;
  /** Seconds until access has to be checked again, if sooner than usual. */
  maxAge?: number;
}

/** Whose access has to be checked again. */
export type RecheckTarget = { channel: string } | { user: string };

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
  /** Channels and users that were checked again, and until when we know it. */
  private readonly rechecked = new Map<string, number>();
  private readonly pending = new Map<string, Session & { expiresAt: number }>();

  /**
   * @param tokenTtl Seconds a token stays valid.
   */
  constructor(private readonly tokenTtl: number) {}

  /**
   * @param isShort Whether access has to be checked again soon.
   */
  public create(
    channels: string[],
    group?: string,
    user?: string,
    isShort = false
  ): { clientId: string; token: string; expiresIn: number } {
    this.removeExpired();
    const clientId = randomUUID();
    this.pending.set(clientId, {
      clientId,
      channels: [...new Set(channels)],
      group,
      user,
      maxAge: isShort ? RECHECKED_MAX_AGE : undefined,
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
    const { clientId: id, channels, group, user, maxAge } = session;
    return { clientId: id, channels, group, user, maxAge };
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
   * Forgets the unused sessions of a channel or user, so that access is checked
   * again.
   */
  public recheck(target: RecheckTarget): void {
    const key = "channel" in target ? `channel:${target.channel}` : `user:${target.user}`;
    remember(this.rechecked, key, RECHECK_MEMORY);
    for (const session of this.pending.values()) {
      if (
        "channel" in target
          ? session.channels.includes(target.channel)
          : session.user === target.user
      ) {
        this.pending.delete(session.clientId);
      }
    }
  }

  public get size(): number {
    return this.pending.size;
  }

  /**
   * Whether access may have changed since the backend checked it.
   *
   * @param accessAge Seconds since the check started, if the backend tells it.
   */
  public isOutdated(channels: string[], user?: string, accessAge?: number): boolean {
    const time = accessAge === undefined ? RECHECK_TIME : accessAge * 1000 + TRANSIT_TIME;
    if (time >= RECHECK_MEMORY) {
      return true;
    }
    const start = Date.now() - time;
    return [`user:${user}`, ...channels.map(channel => `channel:${channel}`)].some(
      key => (this.rechecked.get(key) ?? 0) - RECHECK_MEMORY >= start
    );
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
