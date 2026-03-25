/**
 * Input validation utilities for channel names and client IDs.
 * Prevents Redis key injection and ensures consistent naming.
 */

interface ValidationResult {
  valid: boolean;
  error?: string;
}

// Channel names: alphanumeric, hyphens, underscores, dots, forward slashes. 1-128 chars.
// eslint-disable-next-line no-useless-escape
const CHANNEL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._\-/]{0,127}$/;

// Client IDs: alphanumeric, hyphens, underscores, dots. 1-128 chars.
// eslint-disable-next-line no-useless-escape
const CLIENT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._\-]{0,127}$/;

export function isValidChannelName(name: string): ValidationResult {
  if (!name || typeof name !== "string") {
    return { valid: false, error: "Channel name is required" };
  }
  if (name.length > 128) {
    return { valid: false, error: "Channel name must be 128 characters or fewer" };
  }
  if (!CHANNEL_NAME_RE.test(name)) {
    return {
      valid: false,
      error:
        "Channel name must start with alphanumeric and contain only letters, numbers, hyphens, underscores, dots, or forward slashes",
    };
  }
  return { valid: true };
}

export function isValidClientId(id: string): ValidationResult {
  if (!id || typeof id !== "string") {
    return { valid: false, error: "Client ID is required" };
  }
  if (id.length > 128) {
    return { valid: false, error: "Client ID must be 128 characters or fewer" };
  }
  if (!CLIENT_ID_RE.test(id)) {
    return {
      valid: false,
      error:
        "Client ID must start with alphanumeric and contain only letters, numbers, hyphens, underscores, or dots",
    };
  }
  return { valid: true };
}
