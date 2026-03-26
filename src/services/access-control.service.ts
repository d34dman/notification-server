import { Redis } from "ioredis";
import { logger } from "../utils/logger";
import { randomUUID } from "node:crypto";
import { redisKeys } from "../utils/redis-keys";

/**
 * Service for managing client IDs and channel access control
 */
interface ClientMetadata {
  userAgent?: string;
  ipAddress?: string;
  [key: string]: unknown;
}

// Detect nested quantifiers that can cause catastrophic backtracking (ReDoS)
const NESTED_QUANTIFIER_RE = /(\+|\*|\?)\)(\+|\*|\?)|\(\?[^)]*(\+|\*)\)(\+|\*)/;

function safeJsonParseArray(value: string | undefined, fallback: string[] = []): string[] {
  try {
    const parsed: unknown = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    logger.warn(`[ACL] Corrupt JSON in Redis, using fallback: ${value?.substring(0, 50)}`);
    return fallback;
  }
}

export class AccessControlService {
  private readonly redis: Redis;
  private readonly clientIdExpiration: number;
  private readonly accessCache: Map<string, { result: boolean; timestamp: number }> = new Map();
  private readonly cacheTTL: number;
  private readonly maxCacheSize = 10000;
  private readonly regexCache: Map<string, RegExp> = new Map();
  private readonly maxRegexCacheSize = 1000;

  constructor(redis: Redis, clientIdExpiration: number = 7 * 24 * 60 * 60) {
    // Default 7 days
    this.redis = redis;
    this.clientIdExpiration = clientIdExpiration;
    this.cacheTTL = parseInt(process.env.ACCESS_CACHE_TTL || "30") * 1000; // default 30s
  }

  /**
   * Validates that a regex pattern is safe to execute (no ReDoS risk)
   */
  private isSafeRegex(pattern: string): boolean {
    if (pattern.length > 256) {
      logger.warn(
        `[ACL] Rejected regex pattern exceeding 256 chars: ${pattern.substring(0, 50)}...`
      );
      return false;
    }

    if (NESTED_QUANTIFIER_RE.test(pattern)) {
      logger.warn(`[ACL] Rejected regex pattern with nested quantifiers: ${pattern}`);
      return false;
    }

    // Verify the pattern is valid regex syntax
    try {
      new RegExp(pattern);
    } catch {
      logger.warn(`[ACL] Rejected invalid regex pattern: ${pattern}`);
      return false;
    }

    return true;
  }

  /**
   * Safely tests a regex pattern against an input string
   */
  private getCompiledRegex(pattern: string): RegExp | null {
    const cached = this.regexCache.get(pattern);
    if (cached) return cached;

    if (!this.isSafeRegex(pattern)) return null;

    try {
      const regex = new RegExp(pattern);
      // Evict oldest entry if cache is full
      if (this.regexCache.size >= this.maxRegexCacheSize) {
        const oldestKey = this.regexCache.keys().next().value;
        if (oldestKey) this.regexCache.delete(oldestKey);
      }
      this.regexCache.set(pattern, regex);
      return regex;
    } catch (error) {
      logger.error(`[ACL] Regex compilation error for pattern "${pattern}":`, error);
      return null;
    }
  }

  private safeRegexTest(pattern: string, input: string): boolean {
    const regex = this.getCompiledRegex(pattern);
    if (!regex) return false;

    try {
      return regex.test(input);
    } catch (error) {
      logger.error(`[ACL] Regex execution error for pattern "${pattern}":`, error);
      return false;
    }
  }

  /**
   * Deletes a client from Redis
   * @param clientId Client ID to delete
   */
  async deleteClient(clientId: string): Promise<void> {
    const key = redisKeys.client(clientId);
    await this.redis.del(key);
  }

  /**
   * Generates a new client ID and stores it in Redis
   * @param metadata Optional metadata to store with the client ID
   * @param clientId Optional client ID to use instead of generating a new one
   * @returns The generated or provided client ID
   */
  async generateClientId(metadata: ClientMetadata = {}, providedId?: string): Promise<string> {
    const clientId = providedId || randomUUID();
    const metadataString = JSON.stringify(metadata);
    if (metadataString.length > 1024) {
      throw new Error("Client metadata must be 1KB or smaller");
    }
    const key = redisKeys.client(clientId);

    await this.redis.set(key, metadataString, "EX", this.clientIdExpiration);

    logger.debug(`Generated new client ID: ${clientId}`);
    return clientId;
  }

  /**
   * Gets the rules for a channel
   * @param channel Channel name
   * @returns Channel rules
   */
  public async getChannelRules(channel: string): Promise<Record<string, string>> {
    const key = redisKeys.channelRules(channel);
    const rules = await this.redis.hgetall(key);
    return rules;
  }

  /**
   * Refreshes the expiration time for a client ID
   * @param clientId Client ID to refresh
   */
  public async refreshClientId(clientId: string): Promise<void> {
    const key = redisKeys.client(clientId);
    const exists = await this.redis.exists(key);
    if (exists === 1) {
      await this.redis.expire(key, this.clientIdExpiration);
      logger.debug(`Refreshed client ID expiration: ${clientId}`);
    }
  }

  /**
   * Validates if a client ID exists and is valid
   * @param clientId Client ID to validate
   * @returns True if client ID is valid
   */
  public async validateClientId(clientId: string): Promise<boolean> {
    const key = redisKeys.client(clientId);
    const exists = await this.redis.exists(key);
    return exists === 1;
  }

  /**
   * Validates if a channel exists
   * @param channel Channel name to validate
   * @returns True if channel exists
   */
  public async validateChannel(channel: string): Promise<boolean> {
    const key = redisKeys.channelRules(channel);
    const exists = await this.redis.exists(key);
    return exists === 1;
  }

  /**
   * Creates a new channel with access control rules
   * @param channel Channel name
   * @param rules Access control rules for the channel
   */
  public async createChannel(
    channel: string,
    rules: {
      allowedClientIds?: string[];
      allowedPatterns?: string[];
      maxSubscribers?: number;
      isPublic?: boolean;
    }
  ): Promise<void> {
    // Validate regex patterns at creation time
    if (rules.allowedPatterns) {
      for (const pattern of rules.allowedPatterns) {
        if (!this.isSafeRegex(pattern)) {
          throw new Error(`Unsafe or invalid regex pattern: ${pattern}`);
        }
      }
    }

    const channelRules = {
      allowedClientIds: JSON.stringify(rules.allowedClientIds || []),
      allowedPatterns: JSON.stringify(rules.allowedPatterns || []),
      maxSubscribers: rules.maxSubscribers?.toString() || "0",
      isPublic: rules.isPublic ? "1" : "0",
    };

    logger.debug("Creating channel with rules:", { channel, rules: channelRules });

    const key = redisKeys.channelRules(channel);
    await this.redis.hset(key, channelRules);

    // Verify the rules were stored correctly
    const storedRules = await this.redis.hgetall(key);
    logger.debug("Stored channel rules:", { channel, storedRules });

    logger.debug(`Created new channel: ${channel} with rules: ${JSON.stringify(rules)}`);
  }

  /**
   * Checks if a client has access to a channel
   * @param clientId Client ID to check
   * @param channel Channel to check access for
   * @returns True if client has access to the channel
   */
  public async hasChannelAccess(clientId: string, channel: string): Promise<boolean> {
    // Check cache first
    const cached = this.getCachedAccess(clientId, channel);
    if (cached !== null) {
      return cached;
    }

    logger.debug("Checking channel access:", { clientId, channel });

    // Get channel rules
    const key = redisKeys.channelRules(channel);
    const rules = await this.redis.hgetall(key);
    logger.debug("Retrieved channel rules:", { channel, rules });

    if (!rules || Object.keys(rules).length === 0) {
      logger.warn(`Channel ${channel} does not exist`);
      this.setCachedAccess(clientId, channel, false);
      return false;
    }

    // If channel is public, allow access
    if (rules.isPublic === "1") {
      logger.debug("Channel is public, allowing access:", { channel, clientId });
      this.setCachedAccess(clientId, channel, true);
      return true;
    }

    // Check explicit client ID allowlist
    const allowedClientIds = safeJsonParseArray(rules.allowedClientIds);
    logger.debug("Checking allowed client IDs:", { allowedClientIds, clientId });

    if (allowedClientIds.includes(clientId)) {
      logger.debug("Client ID found in allowlist:", { clientId, channel });
      this.setCachedAccess(clientId, channel, true);
      return true;
    }

    // Check pattern matching
    const allowedPatterns = safeJsonParseArray(rules.allowedPatterns);
    logger.debug("Checking allowed patterns:", { allowedPatterns, clientId });

    for (const pattern of allowedPatterns) {
      if (this.safeRegexTest(pattern, clientId)) {
        logger.debug("Client ID matches pattern:", { pattern, clientId, channel });
        this.setCachedAccess(clientId, channel, true);
        return true;
      }
    }

    // If no rules match and channel is not public, deny access
    logger.debug("Access denied - no matching rules:", { clientId, channel });
    this.setCachedAccess(clientId, channel, false);
    return false;
  }

  /**
   * Gets all channels a client has access to
   * @param clientId Client ID to check
   * @returns Array of accessible channel names
   */
  public async getAccessibleChannels(clientId: string): Promise<string[]> {
    const accessibleChannels: string[] = [];

    // Get all channel keys using SCAN instead of KEYS to avoid blocking Redis
    const scanPattern = redisKeys.allChannels() + ":rules";
    const channelKeys: string[] = [];
    const stream = this.redis.scanStream({ match: scanPattern, count: 100 });

    for await (const keys of stream) {
      channelKeys.push(...(keys as string[]));
    }

    if (channelKeys.length === 0) return accessibleChannels;

    // Batch all hgetall calls into a single pipeline
    const pipeline = this.redis.pipeline();
    for (const key of channelKeys) {
      pipeline.hgetall(key);
    }
    const results = await pipeline.exec();

    for (let i = 0; i < channelKeys.length; i++) {
      const [err, rules] = (results?.[i] || [null, {}]) as [Error | null, Record<string, string>];
      if (err || !rules || Object.keys(rules).length === 0) continue;

      // Extract channel name from prefixed key format: {prefix}:channel:{channel}:rules
      const suffix = redisKeys.extractSuffix(channelKeys[i]);
      const channel = suffix.replace("channel:", "").replace(":rules", "");

      // Check if channel is public
      if (rules.isPublic === "1") {
        accessibleChannels.push(channel);
        continue;
      }

      // Check if client is in allowedClientIds
      const allowedClientIds = safeJsonParseArray(rules.allowedClientIds);
      if (allowedClientIds.includes(clientId)) {
        accessibleChannels.push(channel);
        continue;
      }

      // Check if client matches any allowed patterns
      const allowedPatterns = safeJsonParseArray(rules.allowedPatterns);
      for (const pattern of allowedPatterns) {
        if (this.safeRegexTest(pattern, clientId)) {
          accessibleChannels.push(channel);
          break;
        }
      }
    }

    return accessibleChannels;
  }

  /**
   * Revokes a client's access to a channel
   * @param clientId Client ID to revoke access for
   * @param channel Channel to revoke access from
   */
  public async revokeChannelAccess(clientId: string, channel: string): Promise<void> {
    const key = redisKeys.channelRules(channel);
    const rules = await this.redis.hgetall(key);
    if (!rules || Object.keys(rules).length === 0) {
      throw new Error(`Channel ${channel} does not exist`);
    }

    const allowedClientIds = safeJsonParseArray(rules.allowedClientIds);
    const updatedClientIds = allowedClientIds.filter((id: string) => id !== clientId);

    await this.redis.hset(key, {
      allowedClientIds: JSON.stringify(updatedClientIds),
    });

    // Invalidate access cache for this client+channel
    this.invalidateAccessCache(clientId, channel);

    logger.debug(`Revoked access for client ${clientId} from channel ${channel}`);
  }

  /**
   * Invalidates cached access decisions
   * @param clientId Client ID to invalidate cache for
   * @param channel Optional specific channel; if omitted, invalidates all entries for clientId
   */
  public invalidateAccessCache(clientId: string, channel?: string): void {
    if (channel) {
      this.accessCache.delete(`${clientId}:${channel}`);
    } else {
      const prefix = `${clientId}:`;
      for (const key of this.accessCache.keys()) {
        if (key.startsWith(prefix)) {
          this.accessCache.delete(key);
        }
      }
    }
  }

  private getCachedAccess(clientId: string, channel: string): boolean | null {
    const key = `${clientId}:${channel}`;
    const entry = this.accessCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > this.cacheTTL) {
      this.accessCache.delete(key);
      return null;
    }
    // LRU: move to end of Map iteration order by re-inserting
    this.accessCache.delete(key);
    this.accessCache.set(key, entry);
    return entry.result;
  }

  private setCachedAccess(clientId: string, channel: string, result: boolean): void {
    // Evict oldest entry if cache is full
    if (this.accessCache.size >= this.maxCacheSize) {
      const oldestKey = this.accessCache.keys().next().value;
      if (oldestKey) this.accessCache.delete(oldestKey);
    }
    this.accessCache.set(`${clientId}:${channel}`, { result, timestamp: Date.now() });
  }
}
