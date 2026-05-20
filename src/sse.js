// SSE broker for chase-start.
//
// Two event types over the wire (per PLAN §3):
//   { type: "tick",      serverNow: <ms> }
//   { type: "startlist", revision, serverNow, source, classConfig, teams, pps, dbState }
//   { type: "dbstate",   serverNow, dbState: { secondary, cacheOnly } }   // pushed on change
//
// Channels are keyed by classKey ("<eventClassId>-<relayLeg>"). Clients that
// connect without ?class= land in the lobby and receive nothing but the 1 Hz
// tick — used by the empty state to keep the wall clock aligned.

import { logger } from "./log.js";

const log = logger("sse");

export class SseBroker {
  constructor({ pps, imminentThresholdS, classConfigList, getDbState }) {
    this.pps = pps;
    this.imminentThresholdS = imminentThresholdS;
    this.classConfigList = classConfigList;
    this.getDbState = getDbState;
    this.channels = new Map(); // classKey -> Set(client)
    this.lobby = new Set();
    this.tickHandle = setInterval(() => this._tickAll(), 1000);
  }

  attach(req, res, classKey, store) {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const client = { res, classKey: classKey || null };

    if (!classKey) {
      this.lobby.add(client);
      // Seed the dropdown immediately — lobby clients otherwise see only
      // ticks and would never receive the class list.
      this._send(client, {
        type: "classes",
        classConfig: this.classConfigList,
        pps: this.pps,
        imminentThresholdS: this.imminentThresholdS,
        dbState: this.getDbState(),
      });
    } else {
      let set = this.channels.get(classKey);
      if (!set) this.channels.set(classKey, (set = new Set()));
      set.add(client);
      // Send the current startlist immediately so the client doesn't wait
      // up to 60 s for the next poll.
      const entry = store.get(classKey);
      if (entry) this._sendStartlist(client, entry);
    }

    // Keep-alive comment every 15 s so intermediaries don't time out the
    // connection during long quiet stretches.
    const heartbeat = setInterval(() => {
      try {
        client.res.write(": ping\n\n");
      } catch {
        // ignore — cleanup handler runs on socket close.
      }
    }, 15000);

    const cleanup = () => {
      clearInterval(heartbeat);
      if (client.classKey) {
        this.channels.get(client.classKey)?.delete(client);
      } else {
        this.lobby.delete(client);
      }
      log.debug(`SSE client disconnected (channel=${client.classKey ?? "lobby"})`);
    };
    req.on("close", cleanup);
    req.on("error", cleanup);
    return client;
  }

  _send(client, payload) {
    try {
      const enriched = { ...payload, serverNow: Date.now() };
      client.res.write(`data: ${JSON.stringify(enriched)}\n\n`);
    } catch {
      // socket likely closed
    }
  }

  _sendStartlist(client, entry) {
    this._send(client, {
      type: "startlist",
      revision: entry.revision,
      source: entry.source,
      pps: this.pps,
      imminentThresholdS: this.imminentThresholdS,
      classConfig: this.classConfigList,
      classKey: entry.key,
      classLabel: entry.config.label,
      teams: entry.teams,
      polledAt: entry.polledAt,
      dbState: { ...this.getDbState(), cacheOnly: entry.source === "cache" },
    });
  }

  broadcastStartlist(classKey, entry) {
    const set = this.channels.get(classKey);
    if (!set || set.size === 0) return;
    for (const c of set) this._sendStartlist(c, entry);
  }

  broadcastDbState(partial) {
    // Sent to ALL clients (channels + lobby).
    const dbState = { ...this.getDbState(), ...partial };
    const seen = new Set();
    const emit = (c) => {
      if (seen.has(c)) return;
      seen.add(c);
      this._send(c, { type: "dbstate", dbState });
    };
    for (const set of this.channels.values()) for (const c of set) emit(c);
    for (const c of this.lobby) emit(c);
  }

  _tickAll() {
    const payload = { type: "tick" };
    const seen = new Set();
    const emit = (c) => {
      if (seen.has(c)) return;
      seen.add(c);
      this._send(c, payload);
    };
    for (const set of this.channels.values()) for (const c of set) emit(c);
    for (const c of this.lobby) emit(c);
  }

  countSubscribers() {
    const seen = new Set();
    for (const set of this.channels.values()) for (const c of set) seen.add(c);
    return seen.size + this.lobby.size;
  }

  close() {
    clearInterval(this.tickHandle);
  }
}
