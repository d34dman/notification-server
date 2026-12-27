/**
 * Redis keys, with a prefix so that several projects can share one Redis.
 */
export const redisKeys = {
  /** Message history of a channel. */
  notification: (channel: string): string =>
    `${process.env.REDIS_KEY_PREFIX || "notification-server"}:notification:${channel}`,
};
