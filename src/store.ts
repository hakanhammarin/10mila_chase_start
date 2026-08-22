// In-memory snapshot store for chase-start startlists.

import { classKey, type ClassConfig } from "./config.js";
import { readSnapshot, writeSnapshot } from "./cache.js";
import { logger } from "./log.js";
import type {
  ClassConfigSummary,
  StoreEntry,
  Team,
} from "./types.js";

const log = logger("store");

export interface IngestResult {
  entry: StoreEntry | null;
  changed: boolean;
}

export class Store {
  readonly byKey = new Map<string, StoreEntry>();

  constructor(readonly classes: ClassConfig[]) {
    for (const config of classes) {
      const key = classKey(config);
      const snapshot = readSnapshot(key);
      this.byKey.set(key, {
        key,
        config,
        teams: snapshot?.teams ?? [],
        revision: snapshot?.revision ?? 0,
        polledAt: snapshot?.polledAt ?? null,
        source: snapshot ? "cache" : "empty",
        hash: snapshot ? hashTeams(snapshot.teams) : null,
      });
    }

    const restored = [...this.byKey.values()].filter(
      (entry) => entry.source === "cache",
    );
    if (restored.length > 0) {
      log.info(
        `Restored ${restored.length} cached snapshot(s) from disk: ${restored
          .map((entry) => entry.key)
          .join(", ")}`,
      );
    }
  }

  classConfigList(): ClassConfigSummary[] {
    return this.classes.map((config) => ({
      key: classKey(config),
      label: config.label,
      eventClassId: config.eventClassId,
      relayLeg: config.relayLeg,
    }));
  }

  get(key: string): StoreEntry | null {
    return this.byKey.get(key) ?? null;
  }

  ingestLive(key: string, teams: Team[]): IngestResult {
    const entry = this.byKey.get(key);
    if (!entry) return { entry: null, changed: false };

    const hash = hashTeams(teams);
    const changed = hash !== entry.hash;
    entry.teams = teams;
    entry.revision = changed ? entry.revision + 1 : entry.revision;
    entry.polledAt = Date.now();
    entry.source = "live";
    entry.hash = hash;

    if (changed) {
      writeSnapshot(key, {
        revision: entry.revision,
        polledAt: entry.polledAt,
        teams,
      });
    }
    return { entry, changed };
  }

  markCacheOnly(key: string): StoreEntry | null {
    const entry = this.byKey.get(key);
    if (!entry) return null;
    if (entry.source !== "empty") entry.source = "cache";
    return entry;
  }
}

function hashTeams(teams: readonly Team[]): string {
  let hash = 0x811c9dc5;
  for (const team of teams) {
    const value =
      `${team.bib}|${team.teamName}|${team.runnerFull}|${team.startTimeMs}`;
    for (let index = 0; index < value.length; index++) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
  }
  return hash.toString(16);
}
