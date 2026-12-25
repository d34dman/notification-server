import { readFileSync } from "fs";
import path from "path";

interface VersionInfo {
  name: string;
  version: string;
  shortCommitHash: string;
  commitHash: string;
  buildTime: string;
}

const readJson = (file: string) => JSON.parse(readFileSync(path.join(__dirname, file), "utf8"));

/**
 * Reads the build information, or falls back to package.json in development.
 */
export function getVersionInfo(): VersionInfo {
  try {
    return readJson("version.json");
  } catch {
    const { name, version } = readJson("../package.json");
    return {
      name,
      version,
      shortCommitHash: "dev",
      commitHash: "development",
      buildTime: new Date().toISOString(),
    };
  }
}
