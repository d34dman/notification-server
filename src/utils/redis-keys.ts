/**
 * Centralized Redis key management with configurable prefix
 * 
 * This utility provides a consistent way to generate Redis keys with a configurable
 * prefix to avoid collisions when sharing Redis instances across multiple projects.
 */

import { logger } from "./logger";

export class RedisKeyManager {
  private readonly prefix: string;

  constructor(prefix?: string) {
    // Default prefix is 'notification-server' if not provided
    this.prefix = prefix || process.env.REDIS_KEY_PREFIX || "notification-server";
    logger.info(`[REDIS] Using key prefix: ${this.prefix}`);
  }

  /**
   * Generate a client key
   * Format: {prefix}:client:{clientId}
   */
  public client(clientId: string): string {
    return `${this.prefix}:client:${clientId}`;
  }

  /**
   * Generate a channel rules key
   * Format: {prefix}:channel:{channel}:rules
   */
  public channelRules(channel: string): string {
    return `${this.prefix}:channel:${channel}:rules`;
  }

  /**
   * Generate a notification history key
   * Format: {prefix}:notification:{channel}
   */
  public notification(channel: string): string {
    return `${this.prefix}:notification:${channel}`;
  }

  /**
   * Generate a subscription key (channel -> clients)
   * Format: {prefix}:subscription:{channel}
   */
  public subscription(channel: string): string {
    return `${this.prefix}:subscription:${channel}`;
  }

  /**
   * Generate a client subscriptions key (client -> channels)
   * Format: {prefix}:client-subscriptions:{clientId}
   */
  public clientSubscriptions(clientId: string): string {
    return `${this.prefix}:client-subscriptions:${clientId}`;
  }

  /**
   * Generate a wildcard pattern for all keys with this prefix
   * Format: {prefix}:*
   */
  public allKeys(): string {
    return `${this.prefix}:*`;
  }

  /**
   * Generate a wildcard pattern for all channel keys
   * Format: {prefix}:channel:*
   */
  public allChannels(): string {
    return `${this.prefix}:channel:*`;
  }

  /**
   * Generate a wildcard pattern for all client keys
   * Format: {prefix}:client:*
   */
  public allClients(): string {
    return `${this.prefix}:client:*`;
  }

  /**
   * Get the current prefix
   */
  public getPrefix(): string {
    return this.prefix;
  }

  /**
   * Check if a key belongs to this prefix
   */
  public isOwnKey(key: string): boolean {
    return key.startsWith(`${this.prefix}:`);
  }

  /**
   * Extract the suffix from a prefixed key
   * Example: "myapp:client:123" -> "client:123"
   */
  public extractSuffix(prefixedKey: string): string {
    if (!this.isOwnKey(prefixedKey)) {
      throw new Error(`Key "${prefixedKey}" does not belong to prefix "${this.prefix}"`);
    }
    return prefixedKey.substring(this.prefix.length + 1);
  }

  /**
   * Log key usage for debugging
   */
  public logKeyUsage(operation: string, key: string): void {
    logger.debug(`[REDIS] ${operation}: ${key}`);
  }
}

// Export a singleton instance
export const redisKeys = new RedisKeyManager();

