// Polls the configured classes once per `poll_interval_s`. On success,
// formats the rows into the wire shape and hands them to the Store. When
// the Store reports a diff, broadcasts a `startlist` SSE event to clients
// watching that classKey. The Store also writes successful results to a
// disk snapshot so the server can keep serving startlists when both DBs
// are down.

import { QUERIES } from "./queries.js";
import { classKey } from "./config.js";
import { logger } from "./log.js";

const log = logger("poll");

export class Poller {
  constructor({ db, store, broker, intervalSeconds, replay }) {
    this.db = db;
    this.store = store;
    this.broker = broker;
    this.intervalMs = intervalSeconds * 1000;
    this.running = false;
    this.wakeup = null;
    this.sleepHandle = null;
    this.lastBroadcastFailover = null;
    this.lastCacheOnly = new Map(); // key -> last logged state
    // Replay/demo mode: one shift per classKey, computed on the first
    // successful poll for that class and reused thereafter so the same
    // teams stay at consistent times across re-polls.
    this.replay = replay ?? { enabled: false, first_start_offset_s: 30 };
    this.replayShiftMs = new Map(); // classKey -> number
  }

  start() {
    if (this.running) return;
    this.running = true;
    this._loop().catch((e) => log.error(`loop crashed: ${e.message}`));
  }

  stop() {
    this.running = false;
    if (this.sleepHandle) clearTimeout(this.sleepHandle);
    if (this.wakeup) {
      const w = this.wakeup;
      this.wakeup = null;
      w();
    }
  }

  // External hook (HTTP refresh) — wake the sleeping loop early.
  refreshNow() {
    if (this.sleepHandle) {
      clearTimeout(this.sleepHandle);
      this.sleepHandle = null;
    }
    if (this.wakeup) {
      const w = this.wakeup;
      this.wakeup = null;
      w();
    }
  }

  async _loop() {
    while (this.running) {
      const startedAt = Date.now();
      try {
        await this._tick();
      } catch (e) {
        log.error(`tick crashed: ${e.message}`);
      }
      if (!this.running) break;
      const elapsed = Date.now() - startedAt;
      const wait = Math.max(0, this.intervalMs - elapsed);
      if (wait > 0) await this._sleep(wait);
    }
  }

  _sleep(ms) {
    return new Promise((resolve) => {
      this.wakeup = resolve;
      this.sleepHandle = setTimeout(() => {
        this.sleepHandle = null;
        this.wakeup = null;
        resolve();
      }, ms);
    });
  }

  async _tick() {
    for (const c of this.store.classes) {
      const key = classKey(c);
      try {
        const rows = await this.db.query(QUERIES.startlist, [
          c.eventClassId,
          c.relayLeg,
          c.cutoff,
        ]);
        let teams = rows.map(formatTeam);
        teams = this._maybeReplay(key, teams);
        const { entry, changed } = this.store.ingestLive(key, teams);
        if (changed) {
          log.info(`startlist ${key} updated (rev ${entry.revision}, ${teams.length} team(s))`);
          this.broker.broadcastStartlist(key, entry);
        }
        this.lastCacheOnly.set(key, false);
      } catch (err) {
        // FailoverPool already logs the underlying error.
        const entry = this.store.markCacheOnly(key);
        const wasCacheOnly = this.lastCacheOnly.get(key) === true;
        if (entry && entry.source === "cache" && !wasCacheOnly) {
          log.warn(`poll ${key} failed — serving cached snapshot (rev ${entry.revision})`);
          this.lastCacheOnly.set(key, true);
          // Re-broadcast so clients flip their banner state.
          this.broker.broadcastStartlist(key, entry);
        }
      }
    }
    this._broadcastFailoverIfChanged();
  }

  _maybeReplay(key, teams) {
    if (!this.replay.enabled || teams.length === 0) return teams;
    let shift = this.replayShiftMs.get(key);
    if (shift == null) {
      const minStart = teams.reduce(
        (m, t) => (t.startTimeMs < m ? t.startTimeMs : m),
        teams[0].startTimeMs,
      );
      const target = Date.now() + this.replay.first_start_offset_s * 1000;
      shift = target - minStart;
      this.replayShiftMs.set(key, shift);
      const hours = (shift / 3_600_000).toFixed(2);
      log.info(`replay ${key}: shifted by ${hours}h (first team starts in ${this.replay.first_start_offset_s}s)`);
    }
    return teams.map((t) => ({ ...t, startTimeMs: t.startTimeMs + shift }));
  }

  _broadcastFailoverIfChanged() {
    const active = this.db.isFailedOver();
    if (this.lastBroadcastFailover === active) return;
    this.lastBroadcastFailover = active;
    this.broker.broadcastDbState({ secondary: active });
  }
}

function formatTeam(r) {
  // runner may be missing if persons row is absent for relayPersonId.
  const first = (r.firstName ?? "").toString().trim();
  const last = (r.familyName ?? "").toString().trim();
  const runnerFull = first || last ? `${first} ${last}`.trim() : "—";

  // mysql2 returns Date objects (dateStrings=false). Guard for safety.
  const startTimeMs =
    r.allocatedStartTime instanceof Date
      ? r.allocatedStartTime.getTime()
      : new Date(r.allocatedStartTime).getTime();

  return {
    bib: r.bib != null ? String(r.bib) : "",
    teamName: r.teamName ?? "",
    runnerFull,
    startTimeMs,
  };
}
