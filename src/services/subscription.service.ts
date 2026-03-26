import Redis from "ioredis";
import { logger } from "../utils/logger";
import { redisKeys } from "../utils/redis-keys";

/**
 * Service for managing channel subscriptions
 */
export class SubscriptionService {
  private readonly redis: Redis;

  constructor(redis: Redis) {
    this.redis = redis;
  }

  /**
   * Subscribe a client to a channel
   */
  public async subscribe(clientId: string, channel: string): Promise<void> {
    try {
      const pipeline = this.redis.pipeline();
      pipeline.sadd(redisKeys.clientSubscriptions(clientId), channel);
      pipeline.sadd(redisKeys.subscription(channel), clientId);
      await pipeline.exec();

      logger.debug(`Client ${clientId} subscribed to channel ${channel}`);
    } catch (error) {
      logger.error(`Error subscribing client ${clientId} to channel ${channel}:`, error);
      throw error;
    }
  }

  /**
   * Unsubscribe a client from a channel
   */
  public async unsubscribe(clientId: string, channel: string): Promise<void> {
    try {
      const pipeline = this.redis.pipeline();
      pipeline.srem(redisKeys.clientSubscriptions(clientId), channel);
      pipeline.srem(redisKeys.subscription(channel), clientId);
      await pipeline.exec();

      logger.debug(`Client ${clientId} unsubscribed from channel ${channel}`);
    } catch (error) {
      logger.error(`Error unsubscribing client ${clientId} from channel ${channel}:`, error);
      throw error;
    }
  }

  /**
   * Get all channels a client is subscribed to
   */
  public async getClientSubscriptions(clientId: string): Promise<string[]> {
    try {
      const key = redisKeys.clientSubscriptions(clientId);
      const result = await this.redis.smembers(key);
      return result;
    } catch (error) {
      logger.error(`Error getting subscriptions for client ${clientId}:`, error);
      throw error;
    }
  }

  /**
   * Get all clients subscribed to a channel
   */
  public async getChannelSubscribers(channel: string): Promise<string[]> {
    try {
      const key = redisKeys.subscription(channel);
      const result = await this.redis.smembers(key);
      return result;
    } catch (error) {
      logger.error(`Error getting subscribers for channel ${channel}:`, error);
      throw error;
    }
  }

  /**
   * Check if a client is subscribed to a channel
   */
  public async isSubscribed(clientId: string, channel: string): Promise<boolean> {
    try {
      const key = redisKeys.clientSubscriptions(clientId);
      const result = await this.redis.sismember(key, channel);
      return result === 1;
    } catch (error) {
      logger.error(
        `Error checking subscription status for client ${clientId} on channel ${channel}:`,
        error
      );
      throw error;
    }
  }
}
