import { randomUUID } from "crypto";
import Redis from "ioredis";
import { NotificationMessage } from "../types";
import { redisKeys } from "../utils/redis-keys";

const HISTORY_LENGTH = 1000;

/**
 * Creates notifications and keeps the history of each channel in Redis.
 */
export class NotificationService {
  constructor(
    private readonly redis: Redis,
    private readonly historyTtl: number
  ) {}

  public createNotification(channel: string, message: string): NotificationMessage {
    return { id: randomUUID(), channel, message, timestamp: Date.now() };
  }

  public async storeNotification(notification: NotificationMessage): Promise<void> {
    const key = redisKeys.notification(notification.channel);
    const results = await this.redis
      .pipeline()
      .lpush(key, JSON.stringify(notification))
      .ltrim(key, 0, HISTORY_LENGTH - 1)
      .expire(key, this.historyTtl)
      .exec();
    const error = results?.find(([err]) => err)?.[0];
    if (error) throw error;
  }

  public async getNotifications(channel: string, limit: number): Promise<NotificationMessage[]> {
    const items = await this.redis.lrange(redisKeys.notification(channel), 0, limit - 1);
    return items.map(item => JSON.parse(item));
  }
}
