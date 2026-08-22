// Poll configured classes and publish changed startlists through SSE.

import type mysql from "mysql2/promise";
import { QUERIES } from "./queries.js";
import { classKey, type ReplayConfig } from "./config.js";
import { logger } from "./log.js";
import type { FailoverPool } from "./db.js";
import type { Store } from "./store.js";
import type { SseBroker } from "./sse.js";
import type { Team } from "./types.js";

const log = logger("poll");

interface StartlistRow extends mysql.RowDataPacket {
  bib: string | number | null;
  teamName: string | null;
  firstName: string | null;
  familyName: string | null;
  allocatedStartTime: Date | string;
}

interface PollerOptions {
  db: FailoverPool;
  store: Store;
  broker: SseBroker;
  intervalSeconds: number;
  replay: ReplayConfig;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class Poller {
  private readonly db: FailoverPool;
  private readonly store: Store;
  private readonly broker: SseBroker;
  private readonly intervalMs: number;
  private readonly replay: ReplayConfig;

  private running = false;
  private wakeup: (() => void) | null = null;
  private sleepHandle: NodeJS.Timeout | null = null;
  private lastBroadcastFailover: boolean | null = null;
  private readonly lastCacheOnly = new Map<string, boolean>();
  private readonly replayShiftMs = new Map<string, number>();

  constructor({
    db,
    store,
    broker,
    intervalSeconds,
    replay,
  }: PollerOptions) {
    this.db = db;
    this.store = store;
    this.broker = broker;
    this.intervalMs = intervalSeconds * 1000;
    this.replay = replay;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop().catch((error: unknown) => {
      log.error(`loop crashed: ${errorMessage(error)}`);
    });
  }

  stop(): void {
    this.running = false;
    if (this.sleepHandle) {
      clearTimeout(this.sleepHandle);
      this.sleepHandle = null;
    }
    this.wakeUpNow();
  }

  refreshNow(): void {
    if (this.sleepHandle) {
      clearTimeout(this.sleepHandle);
      this.sleepHandle = null;
    }
    this.wakeUpNow();
  }

  private wakeUpNow(): void {
    if (!this.wakeup) return;
    const wakeup = this.wakeup;
    this.wakeup = null;
    wakeup();
  }

  private async loop(): Promise<void> {
    while (this.running) {
      const startedAt = Date.now();
      try {
        await this.tick();
      } catch (error) {
        log.error(`tick crashed: ${errorMessage(error)}`);
      }
      if (!this.running) break;

      const elapsed = Date.now() - startedAt;
      const wait = Math.max(0, this.intervalMs - elapsed);
      if (wait > 0) await this.sleep(wait);
    }
  }

  private sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
      this.wakeup = resolve;
      this.sleepHandle = setTimeout(() => {
        this.sleepHandle = null;
        this.wakeup = null;
        resolve();
      }, milliseconds);
    });
  }

  private async tick(): Promise<void> {
    for (const config of this.store.classes) {
      const key = classKey(config);
      try {
        const rows = await this.db.query<StartlistRow[]>(QUERIES.startlist, [
          config.eventClassId,
          config.relayLeg,
          config.cutoff,
        ]);
        const teams = this.maybeReplay(key, rows.map(formatTeam));
        const { entry, changed } = this.store.ingestLive(key, teams);
        if (entry && changed) {
          log.info(
            `startlist ${key} updated (rev ${entry.revision}, ${teams.length} team(s))`,
          );
          this.broker.broadcastStartlist(key, entry);
        }
        this.lastCacheOnly.set(key, false);
      } catch {
        // FailoverPool logs the underlying database error.
        const entry = this.store.markCacheOnly(key);
        const wasCacheOnly = this.lastCacheOnly.get(key) === true;
        if (entry?.source === "cache" && !wasCacheOnly) {
          log.warn(
            `poll ${key} failed — serving cached snapshot (rev ${entry.revision})`,
          );
          this.lastCacheOnly.set(key, true);
          this.broker.broadcastStartlist(key, entry);
        }
      }
    }
    this.broadcastFailoverIfChanged();
  }

  private maybeReplay(key: string, teams: Team[]): Team[] {
    if (!this.replay.enabled || teams.length === 0) return teams;

    let shift = this.replayShiftMs.get(key);
    if (shift === undefined) {
      const firstTeam = teams[0];
      if (!firstTeam) return teams;

      const minStart = teams.reduce(
        (minimum, team) => Math.min(minimum, team.startTimeMs),
        firstTeam.startTimeMs,
      );
      const target = Date.now() + this.replay.first_start_offset_s * 1000;
      shift = target - minStart;
      this.replayShiftMs.set(key, shift);
      const hours = (shift / 3_600_000).toFixed(2);
      log.info(
        `replay ${key}: shifted by ${hours}h (first team starts in ${this.replay.first_start_offset_s}s)`,
      );
    }

    return teams.map((team) => ({
      ...team,
      startTimeMs: team.startTimeMs + shift,
    }));
  }

  private broadcastFailoverIfChanged(): void {
    const active = this.db.isFailedOver();
    if (this.lastBroadcastFailover === active) return;
    this.lastBroadcastFailover = active;
    this.broker.broadcastDbState({ secondary: active });
  }
}

function formatTeam(row: StartlistRow): Team {
  const first = (row.firstName ?? "").trim();
  const last = (row.familyName ?? "").trim();
  const runnerFull = first || last ? `${first} ${last}`.trim() : "—";
  const startTimeMs =
    row.allocatedStartTime instanceof Date
      ? row.allocatedStartTime.getTime()
      : new Date(row.allocatedStartTime).getTime();

  if (!Number.isFinite(startTimeMs)) {
    throw new Error(`Invalid allocatedStartTime for bib ${String(row.bib ?? "")}`);
  }

  return {
    bib: row.bib === null ? "" : String(row.bib),
    teamName: row.teamName ?? "",
    runnerFull,
    startTimeMs,
  };
}
