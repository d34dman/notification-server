import { logger } from "./logger";

interface EnvVariables {
  PORT: string;
  REDIS_URL: string;
  WS_PORT: string;
}

export function validateEnv(): void {
  const requiredEnvVars: (keyof EnvVariables)[] = ["PORT", "REDIS_URL", "WS_PORT"];

  const missingEnvVars = requiredEnvVars.filter(envVar => !process.env[envVar]);

  if (missingEnvVars.length > 0) {
    logger.error(`Missing required environment variables: ${missingEnvVars.join(", ")}`);
    process.exit(1);
  }

  logger.debug("Environment variables validated successfully");

  // Require API key in production; warn in development
  if (!process.env.API_KEY) {
    if (process.env.NODE_ENV === "production") {
      logger.error("API_KEY is required in production. Set the API_KEY environment variable.");
      process.exit(1);
    }
    logger.warn("[AUTH] API_KEY not set — HTTP API endpoints are unprotected");
  }
}
