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

async function main() {
  const cfg = loadConfig();
  log.info(`Config loaded from ${cfg.__source}`);

  const db = new FailoverPool(cfg);
  const store = new Store(cfg.classes);
  const broker = new SseBroker({
    pps: cfg.pps,
    imminentThresholdS: cfg.imminent_threshold_s,
    classConfigList: store.classConfigList(),
    getDbState: () => ({
      secondary: db.isFailedOver(),
      // cacheOnly is per-class; the global "any class on cache" view is
      // approximated here so the lobby's tickless dbstate event has useful
      // content. The per-class truth ships inside each startlist payload.
      cacheOnly: [...store.byKey.values()].some((e) => e.source === "cache"),
    }),
  });
  const poller = new Poller({
    db,
    store,
    broker,
    intervalSeconds: cfg.poll_interval_s,
    replay: cfg.replay,
  });
  if (cfg.replay.enabled) {
    log.info(
      `Replay mode ON — first team in each class starts ${cfg.replay.first_start_offset_s}s after first poll`,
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
      classes: cfg.classes.length,
      sseClients: broker.countSubscribers(),
    });
  });

  app.get("/classes", (_req, res) => {
    res.json({
      classes: store.classConfigList(),
      dbState: {
        secondary: db.isFailedOver(),
        cacheOnly: [...store.byKey.values()].some((e) => e.source === "cache"),
      },
    });
  });

  app.post("/refresh", (_req, res) => {
    poller.refreshNow();
    res.json({ ok: true });
  });

  app.get("/events", (req, res) => {
    const param = (req.query.class ?? "").toString().trim();
    let resolvedKey = null;
    if (param !== "") {
      // Accept either the classKey form ("2-4") or the label ("Herrkavlen").
      const byKey = cfg.classes.find((c) => classKey(c) === param);
      const byLabel = !byKey && cfg.classes.find((c) => c.label === param);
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

  const server = app.listen(cfg.http_port, () => {
    log.info(`Listening on http://0.0.0.0:${cfg.http_port}`);
  });

  const shutdown = async (sig) => {
    log.info(`Got ${sig}, shutting down`);
    poller.stop();
    broker.close();
    server.close();
    await db.close();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(`fatal: ${err.stack || err.message}`);
  process.exit(1);
});
