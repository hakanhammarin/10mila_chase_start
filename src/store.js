// In-memory snapshot store for chase-start startlists.
//
// One entry per configured class (key = `${eventClassId}-${relayLeg}`). Each
// entry holds the last successful poll's team list, plus metadata used to
// detect diffs across polls and to surface DB state to clients.
//
// "source" tracks where the current snapshot came from:
//   "live"      — fresh from the active DB pool
//   "cache"     — read from disk because both DBs are down
//   "empty"     — server has never seen a successful poll for this key

import { classKey } from "./config.js";
import { readSnapshot, writeSnapshot } from "./cache.js";
import { logger } from "./log.js";

const log = logger("store");

export class Store {
  constructor(classes) {
    this.classes = classes;
    this.byKey = new Map();
    for (const c of classes) {
      const key = classKey(c);
      const snap = readSnapshot(key);
      this.byKey.set(key, {
        key,
        config: c,
        teams: snap?.teams ?? [],
        revision: snap?.revision ?? 0,
        polledAt: snap?.polledAt ?? null,
        source: snap ? "cache" : "empty",
        // hash of the last team set we successfully ingested — used to skip
        // emitting `startlist` events when nothing changed.
        hash: snap ? hashTeams(snap.teams ?? []) : null,
      });
    }
    if (this.byKey.size > 0) {
      const restored = [...this.byKey.values()].filter((e) => e.source === "cache");
      if (restored.length > 0) {
        log.info(
          `Restored ${restored.length} cached snapshot(s) from disk: ${restored
            .map((e) => e.key)
            .join(", ")}`,
        );
      }
    }
  }

  classConfigList() {
    return this.classes.map((c) => ({
      key: classKey(c),
      label: c.label,
      eventClassId: c.eventClassId,
      relayLeg: c.relayLeg,
    }));
  }

  get(key) {
    return this.byKey.get(key) ?? null;
  }

  // Returns { entry, changed } where `changed` is true iff the team set differs
  // from the previously stored snapshot for this key.
  ingestLive(key, teams) {
    const entry = this.byKey.get(key);
    if (!entry) return { entry: null, changed: false };
    const h = hashTeams(teams);
    const changed = h !== entry.hash;
    entry.teams = teams;
    entry.revision = changed ? entry.revision + 1 : entry.revision;
    entry.polledAt = Date.now();
    entry.source = "live";
    entry.hash = h;
    if (changed) {
      writeSnapshot(key, {
        revision: entry.revision,
        polledAt: entry.polledAt,
        teams,
      });
    }
    return { entry, changed };
  }

  // Called when the poll for `key` failed and we're falling back to disk.
  markCacheOnly(key) {
    const entry = this.byKey.get(key);
    if (!entry) return null;
    if (entry.source !== "empty") entry.source = "cache";
    return entry;
  }
}

// Stable hash over the team set used to detect a diff between polls.
// Tracks bib, team, runner, and start time — anything that affects render.
function hashTeams(teams) {
  let h = 0x811c9dc5;
  for (const t of teams) {
    const s = `${t.bib}|${t.teamName}|${t.runnerFull}|${t.startTimeMs}`;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h.toString(16);
}
