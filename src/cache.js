// On-disk JSON snapshot per class. Used when both DBs are down — the server
// keeps serving the last successful poll's result so the kiosk doesn't
// blank out. One file per classKey under ./data/.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./log.js";

const log = logger("cache");
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const dataDir = path.join(root, "data");

function ensureDir() {
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
}

function fileFor(key) {
  // Sanitize: only [a-zA-Z0-9_-] survive — classKey is "<eventClassId>-<leg>"
  // so this is a no-op in practice, but defensive.
  const safe = String(key).replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(dataDir, `startlist-${safe}.json`);
}

export function writeSnapshot(key, payload) {
  try {
    ensureDir();
    const tmp = fileFor(key) + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(payload));
    fs.renameSync(tmp, fileFor(key));
  } catch (err) {
    log.warn(`snapshot write failed for ${key}: ${err.message}`);
  }
}

export function readSnapshot(key) {
  try {
    const p = fileFor(key);
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (err) {
    log.warn(`snapshot read failed for ${key}: ${err.message}`);
    return null;
  }
}
