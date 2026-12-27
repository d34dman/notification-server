import dotenv from "dotenv";
import { logger } from "./utils/logger";
import { validateEnv } from "./utils/env";
import { configFromEnv } from "./config";
import { NotificationServer } from "./server";
import { getVersionInfo } from "./version";

dotenv.config({ quiet: true });
validateEnv();
logger.level = process.env.LOG_LEVEL || "info";

const version = getVersionInfo();
logger.info(`🚀 Starting ${version.name}`);
logger.info(`Version: ${version.version} (${version.shortCommitHash})`);
logger.info(`Commit hash: ${version.commitHash}`);
logger.info(`Build time: ${version.buildTime}`);

const server = new NotificationServer(configFromEnv());

async function shutdown(signal: string): Promise<void> {
  logger.info(`${signal} received, shutting down gracefully`);
  try {
    await server.stop();
    process.exit(0);
  } catch (error) {
    logger.error(`Error during graceful shutdown: ${error}`);
    process.exit(1);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

server.start().catch(error => {
  logger.error(`Failed to start: ${error}`);
  process.exit(1);
});
