import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { loadConfig, classKey } from "./config.js";
import { FailoverPool } from "./db.js";
import { Store } from "./store.js";
import { SseBroker } from "./sse.js";
import { Poller } from "./poll.js";
import { logger } from "./log.js";

const log = logger("server");
const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, "..", "public");

function errorDetails(error: unknown): string {
  if (error instanceof Error) return error.stack ?? error.message;
  return String(error);
}

async function main(): Promise<void> {
  const config = loadConfig();
  log.info(`Config loaded from ${config.__source}`);

  const db = new FailoverPool(config);
  const store = new Store(config.classes);
  const broker = new SseBroker({
    pps: config.pps,
    imminentThresholdS: config.imminent_threshold_s,
    classConfigList: store.classConfigList(),
    getDbState: () => ({
      secondary: db.isFailedOver(),
      cacheOnly: [...store.byKey.values()].some(
        (entry) => entry.source === "cache",
      ),
    }),
  });
  const poller = new Poller({
    db,
    store,
    broker,
    intervalSeconds: config.poll_interval_s,
    replay: config.replay,
  });

  if (config.replay.enabled) {
    log.info(
      `Replay mode ON — first team in each class starts ${config.replay.first_start_offset_s}s after first poll`,
    );
  }

  db.onActiveChange((active) => {
    log.info(`DB active pool changed -> ${active}`);
    broker.broadcastDbState({ secondary: active === "secondary" });
  });

  poller.start();

  const app = express();
  app.disable("x-powered-by");

  app.get("/healthz", (_req, res) => {
    res.json({
      ok: true,
      db: db.isFailedOver() ? "secondary" : "primary",
      classes: config.classes.length,
      sseClients: broker.countSubscribers(),
    });
  });

  app.get("/classes", (_req, res) => {
    res.json({
      classes: store.classConfigList(),
      dbState: {
        secondary: db.isFailedOver(),
        cacheOnly: [...store.byKey.values()].some(
          (entry) => entry.source === "cache",
        ),
      },
    });
  });

  app.post("/refresh", (_req, res) => {
    poller.refreshNow();
    res.json({ ok: true });
  });

  app.get("/events", (req, res) => {
    const param = String(req.query.class ?? "").trim();
    let resolvedKey: string | null = null;

    if (param) {
      const byKey = config.classes.find(
        (classConfig) => classKey(classConfig) === param,
      );
      const byLabel =
        !byKey &&
        config.classes.find((classConfig) => classConfig.label === param);
      const match = byKey ?? byLabel;

      if (!match) {
        res.status(404).json({ error: `Unknown class: ${param}` });
        return;
      }
      resolvedKey = classKey(match);
    }

    broker.attach(req, res, resolvedKey, store);
  });

  app.use(express.static(publicDir, { extensions: ["html"] }));

  const server = app.listen(config.http_port, () => {
    log.info(`Listening on http://0.0.0.0:${config.http_port}`);
  });

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    log.info(`Got ${signal}, shutting down`);
    poller.stop();
    broker.close();
    server.close();
    await db.close();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

void main().catch((error: unknown) => {
  console.error(`fatal: ${errorDetails(error)}`);
  process.exitCode = 1;
});
