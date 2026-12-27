/**
 * A published message.
 */
export interface NotificationMessage {
  id: string;
  channel: string;
  message: string;
  /** Unix time in milliseconds. */
  timestamp: number;
}
