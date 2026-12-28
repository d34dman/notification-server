import { randomBytes } from "crypto";
import { NotificationMessage } from "../types";

const MAX_AGE = 5 * 60 * 1000;
const MAX_MESSAGES = 1000;
const MAX_CHARACTERS = 10 * 1024 * 1024;
/** Loading everything again is cheaper for a client that missed more. */
const MAX_MISSED = 100;
const MAX_MISSED_CHARACTERS = 256 * 1024;

interface Entry {
  position: number;
  notification: NotificationMessage;
  /** What clients get. Encoded only once, because many may ask for it. */
  encoded: string;
}

/**
 * Remembers the latest messages, so that clients can catch up after a short
 * interruption.
 *
 * A cursor marks a position in the log. Clients get it with every message and
 * send the last one when they come back. It is only valid for this process,
 * because messages may be missing after a restart.
 */
export class MessageLog {
  private readonly id = randomBytes(6).toString("hex");
  private readonly entries: Entry[] = [];
  private position = 0;
  /** Position of the newest message that is no longer in the log. */
  private dropped = 0;
  private characters = 0;

  public get cursor(): string {
    return this.toCursor(this.position);
  }

  /**
   * Adds a message and returns it as clients get it.
   */
  public add(notification: NotificationMessage): string {
    this.position++;
    const { channel } = notification;
    const encoded = JSON.stringify({
      type: "notification",
      channel,
      data: notification,
      cursor: this.cursor,
    });
    this.entries.push({ position: this.position, notification, encoded });
    this.characters += notification.message.length;
    this.dropOld();
    return encoded;
  }

  /**
   * Returns the encoded messages of the channels that came after the cursor.
   *
   * Undefined means that it is not known, or too much to send.
   */
  public getMissed(cursor: unknown, channels: string[]): string[] | undefined {
    // It comes from the client, so it can be anything.
    if (typeof cursor !== "string") {
      return undefined;
    }
    const [, id, digits] = /^([0-9a-f]+)-(\d{1,15})$/.exec(cursor) ?? [];
    const position = Number(digits);
    this.dropOld();
    if (id !== this.id || position > this.position || position < this.dropped) {
      return undefined;
    }
    const wanted = new Set(channels);
    const missed = this.entries.filter(
      entry => entry.position > position && wanted.has(entry.notification.channel)
    );
    const characters = missed.reduce((sum, entry) => sum + entry.notification.message.length, 0);
    return missed.length > MAX_MISSED || characters > MAX_MISSED_CHARACTERS
      ? undefined
      : missed.map(entry => entry.encoded);
  }

  private toCursor(position: number): string {
    return `${this.id}-${position}`;
  }

  private dropOld(): void {
    const oldest = Date.now() - MAX_AGE;
    let [entry] = this.entries;
    while (
      entry &&
      (this.entries.length > MAX_MESSAGES ||
        this.characters > MAX_CHARACTERS ||
        entry.notification.timestamp < oldest)
    ) {
      this.entries.shift();
      this.dropped = entry.position;
      this.characters -= entry.notification.message.length;
      [entry] = this.entries;
    }
  }
}
