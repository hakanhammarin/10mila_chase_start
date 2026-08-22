import type { ClassConfig } from "./config.js";

export interface Team {
  bib: string;
  teamName: string;
  runnerFull: string;
  startTimeMs: number;
}

export interface Snapshot {
  revision: number;
  polledAt: number;
  teams: Team[];
}

export type StoreSource = "live" | "cache" | "empty";

export interface StoreEntry {
  key: string;
  config: ClassConfig;
  teams: Team[];
  revision: number;
  polledAt: number | null;
  source: StoreSource;
  hash: string | null;
}

export interface ClassConfigSummary {
  key: string;
  label: string;
  eventClassId: number;
  relayLeg: number;
}

export interface DbState {
  secondary: boolean;
  cacheOnly: boolean;
}
