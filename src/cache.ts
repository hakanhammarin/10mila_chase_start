// On-disk JSON snapshot per class. Used when both databases are unavailable.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./log.js";
import type { Snapshot, Team } from "./types.js";

const log = logger("cache");
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const dataDir = path.join(root, "data");

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ensureDir(): void {
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
}

function fileFor(key: string): string {
  const safe = key.replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(dataDir, `startlist-${safe}.json`);
}

export function writeSnapshot(key: string, payload: Snapshot): void {
  try {
    ensureDir();
    const destination = fileFor(key);
    const temporary = `${destination}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(payload));
    fs.renameSync(temporary, destination);
  } catch (error) {
    log.warn(`snapshot write failed for ${key}: ${errorMessage(error)}`);
  }
}

export function readSnapshot(key: string): Snapshot | null {
  try {
    const snapshotPath = fileFor(key);
    if (!fs.existsSync(snapshotPath)) return null;

    const value: unknown = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
    if (!isSnapshot(value)) {
      throw new Error("snapshot has an invalid structure");
    }
    return value;
  } catch (error) {
    log.warn(`snapshot read failed for ${key}: ${errorMessage(error)}`);
    return null;
  }
}

function isSnapshot(value: unknown): value is Snapshot {
  if (!isRecord(value)) return false;
  return (
    Number.isInteger(value.revision) &&
    typeof value.polledAt === "number" &&
    Number.isFinite(value.polledAt) &&
    Array.isArray(value.teams) &&
    value.teams.every(isTeam)
  );
}

function isTeam(value: unknown): value is Team {
  if (!isRecord(value)) return false;
  return (
    typeof value.bib === "string" &&
    typeof value.teamName === "string" &&
    typeof value.runnerFull === "string" &&
    typeof value.startTimeMs === "number" &&
    Number.isFinite(value.startTimeMs)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
