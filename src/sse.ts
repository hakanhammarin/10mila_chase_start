import type { Request, Response } from "express";
import { logger } from "./log.js";
import type { Store } from "./store.js";
import type {
  ClassConfigSummary,
  DbState,
  StoreEntry,
} from "./types.js";

const log = logger("sse");

interface SseClient {
  res: Response;
  classKey: string | null;
}

interface SseBrokerOptions {
  pps: number;
  imminentThresholdS: number;
  classConfigList: ClassConfigSummary[];
  getDbState: () => DbState;
}

type SsePayload = { type: string } & Record<string, unknown>;

export class SseBroker {
  private readonly pps: number;
  private readonly imminentThresholdS: number;
  private readonly classConfigList: ClassConfigSummary[];
  private readonly getDbState: () => DbState;
  private readonly channels = new Map<string, Set<SseClient>>();
  private readonly lobby = new Set<SseClient>();
  private readonly tickHandle: NodeJS.Timeout;

  constructor({
    pps,
    imminentThresholdS,
    classConfigList,
    getDbState,
  }: SseBrokerOptions) {
    this.pps = pps;
    this.imminentThresholdS = imminentThresholdS;
    this.classConfigList = classConfigList;
    this.getDbState = getDbState;
    this.tickHandle = setInterval(() => this.tickAll(), 1000);
  }

  attach(
    req: Request,
    res: Response,
    classKey: string | null,
    store: Store,
  ): SseClient {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const client: SseClient = { res, classKey };

    if (!classKey) {
      this.lobby.add(client);
      this.send(client, {
        type: "classes",
        classConfig: this.classConfigList,
        pps: this.pps,
        imminentThresholdS: this.imminentThresholdS,
        dbState: this.getDbState(),
      });
    } else {
      let subscribers = this.channels.get(classKey);
      if (!subscribers) {
        subscribers = new Set();
        this.channels.set(classKey, subscribers);
      }
      subscribers.add(client);
      const entry = store.get(classKey);
      if (entry) this.sendStartlist(client, entry);
    }

    const heartbeat = setInterval(() => {
      try {
        client.res.write(": ping\n\n");
      } catch {
        // The cleanup handler runs when the socket closes.
      }
    }, 15_000);

    let cleanedUp = false;
    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearInterval(heartbeat);
      if (client.classKey) {
        this.channels.get(client.classKey)?.delete(client);
      } else {
        this.lobby.delete(client);
      }
      log.debug(
        `SSE client disconnected (channel=${client.classKey ?? "lobby"})`,
      );
    };
    req.once("close", cleanup);
    req.once("error", cleanup);
    return client;
  }

  private send(client: SseClient, payload: SsePayload): void {
    try {
      const enriched = { ...payload, serverNow: Date.now() };
      client.res.write(`data: ${JSON.stringify(enriched)}\n\n`);
    } catch {
      // The socket is likely already closed.
    }
  }

  private sendStartlist(client: SseClient, entry: StoreEntry): void {
    this.send(client, {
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

  broadcastStartlist(classKey: string, entry: StoreEntry): void {
    const subscribers = this.channels.get(classKey);
    if (!subscribers) return;
    for (const client of subscribers) this.sendStartlist(client, entry);
  }

  broadcastDbState(partial: Partial<DbState>): void {
    const dbState = { ...this.getDbState(), ...partial };
    this.forEachClient((client) => {
      this.send(client, { type: "dbstate", dbState });
    });
  }

  private tickAll(): void {
    this.forEachClient((client) => {
      this.send(client, { type: "tick" });
    });
  }

  private forEachClient(callback: (client: SseClient) => void): void {
    const seen = new Set<SseClient>();
    for (const subscribers of this.channels.values()) {
      for (const client of subscribers) {
        if (!seen.has(client)) {
          seen.add(client);
          callback(client);
        }
      }
    }
    for (const client of this.lobby) {
      if (!seen.has(client)) callback(client);
    }
  }

  countSubscribers(): number {
    const clients = new Set<SseClient>();
    for (const subscribers of this.channels.values()) {
      for (const client of subscribers) clients.add(client);
    }
    for (const client of this.lobby) clients.add(client);
    return clients.size;
  }

  close(): void {
    clearInterval(this.tickHandle);
  }
}
