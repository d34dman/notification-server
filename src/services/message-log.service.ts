import { randomBytes } from "crypto";
import { NotificationMessage } from "../types";

const MAX_AGE = 5 * 60 * 1000;
const MAX_MESSAGES = 1000;
const MAX_CHARACTERS = 10 * 1024 * 1024;
/** Loading everything again is cheaper for a client that missed more. */
const MAX_MISSED = 100;

export interface LoggedNotification {
  notification: NotificationMessage;
  cursor: string;
}

interface Entry extends LoggedNotification {
  position: number;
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

  public add(notification: NotificationMessage): string {
    this.position++;
    const cursor = this.cursor;
    this.entries.push({ notification, cursor, position: this.position });
    this.characters += notification.message.length;
    this.dropOld();
    return cursor;
  }

  /**
   * Returns what was published in the channels after the cursor.
   *
   * Undefined means that it is not known, or too much to send.
   */
  public getMissed(cursor: unknown, channels: string[]): LoggedNotification[] | undefined {
    const [, id, digits] = /^([0-9a-f]+)-(\d{1,15})$/.exec(String(cursor)) ?? [];
    const position = Number(digits);
    this.dropOld();
    if (id !== this.id || position > this.position || position < this.dropped) {
      return undefined;
    }
    const wanted = new Set(channels);
    const missed = this.entries.filter(
      entry => entry.position > position && wanted.has(entry.notification.channel)
    );
    return missed.length > MAX_MISSED ? undefined : missed;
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
