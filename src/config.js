import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

function readYaml(p) {
  return yaml.load(fs.readFileSync(p, "utf8"));
}

export function loadConfig() {
  const explicit = process.env.CHASE_START_CONFIG;
  const candidates = [
    explicit,
    path.join(root, "config.yml"),
    path.join(root, "config.yaml"),
    "/etc/chase_start/config.yml",
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const cfg = readYaml(p);
      cfg.__source = p;
      return withDefaults(cfg);
    }
  }

  throw new Error(
    `No config found. Looked in: ${candidates.join(", ")}. Copy config.example.yml to config.yml and fill in DB credentials + classes.`,
  );
}

function withDefaults(cfg) {
  cfg.poll_interval_s ??= 60;
  cfg.http_port ??= 8081;
  cfg.pps ??= 30;
  // Rows whose start is within this many seconds turn yellow on the client
  // ("imminent" state). Tunable per-race. The exact second the horn fires,
  // the row flips to GO/red and the yellow goes away.
  cfg.imminent_threshold_s ??= 5;

  cfg.failover ??= {};
  cfg.failover.failures_before_switch ??= 3;
  cfg.failover.query_timeout_s ??= 3;
  cfg.failover.primary_recheck_s ??= 30;

  // Replay/demo mode. When enabled, the poller rebases every team's
  // allocatedStartTime so the earliest-starting team in each class starts
  // `first_start_offset_s` after the first successful poll for that class.
  // Cluster timing and inter-team gaps are preserved.
  cfg.replay ??= {};
  cfg.replay.enabled ??= false;
  cfg.replay.first_start_offset_s ??= 30;
  if (typeof cfg.replay.enabled !== "boolean") {
    throw new Error("config.replay.enabled must be a boolean");
  }
  if (typeof cfg.replay.first_start_offset_s !== "number") {
    throw new Error("config.replay.first_start_offset_s must be a number");
  }

  if (!Array.isArray(cfg.classes) || cfg.classes.length === 0) {
    throw new Error(
      "config.classes must be a non-empty array of { label, eventClassId, relayLeg, cutoff }",
    );
  }
  for (const [i, c] of cfg.classes.entries()) {
    if (
      typeof c.label !== "string" ||
      !Number.isInteger(c.eventClassId) ||
      !Number.isInteger(c.relayLeg) ||
      typeof c.cutoff !== "string"
    ) {
      throw new Error(
        `config.classes[${i}] must have { label: string, eventClassId: int, relayLeg: int, cutoff: "YYYY-MM-DD HH:MM:SS" }`,
      );
    }
  }

  return cfg;
}

// Stable identifier used in the URL ?class=... param and as the SSE channel
// key. Encodes the (eventClassId, relayLeg) pair the operator picked.
export function classKey(c) {
  return `${c.eventClassId}-${c.relayLeg}`;
}
