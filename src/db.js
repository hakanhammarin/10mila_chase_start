import mysql from "mysql2/promise";
import { logger } from "./log.js";

const log = logger("db");

function makePool(conf, queryTimeoutSeconds) {
  return mysql.createPool({
    host: conf.host,
    port: conf.port || 3306,
    user: conf.user,
    password: conf.password,
    database: conf.database,
    waitForConnections: true,
    connectionLimit: 4,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0,
    dateStrings: false,
    // OLA stores DATETIME values in the DB server's local timezone (typically
    // Europe/Stockholm). With timezone: "Z" mysql2 would parse them as UTC,
    // shifting allocatedStartTime by ~2h. "local" interprets them in this
    // process's TZ — set TZ=Europe/Stockholm on the host if the distro
    // defaults to UTC.
    timezone: "local",
    charset: "utf8mb4",
    connectTimeout: queryTimeoutSeconds * 1000,
  });
}

function isConfigured(conf) {
  return Boolean(conf && conf.host && conf.user && conf.database);
}

export class FailoverPool {
  constructor(cfg) {
    this.cfg = cfg;
    this.failover = cfg.failover;
    this.primary = makePool(cfg.mysql.primary, this.failover.query_timeout_s);
    this.secondary = isConfigured(cfg.mysql.secondary)
      ? makePool(cfg.mysql.secondary, this.failover.query_timeout_s)
      : null;
    this.active = "primary";
    this.consecutiveFailures = 0;
    this.recheckTimer = null;
    this.listeners = new Set();
  }

  onActiveChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit() {
    for (const fn of this.listeners) {
      try {
        fn(this.active);
      } catch {
        // ignore listener errors
      }
    }
  }

  isFailedOver() {
    return this.active === "secondary";
  }

  async query(sql, params = []) {
    const pool = this.active === "primary" ? this.primary : this.secondary;
    if (!pool) {
      throw new Error("No active database pool available");
    }
    try {
      const [rows] = await this._withTimeout(
        pool.query(sql, params),
        this.failover.query_timeout_s * 1000,
      );
      if (this.active === "primary") this.consecutiveFailures = 0;
      return rows;
    } catch (err) {
      if (this.active === "primary") {
        const prev = this.consecutiveFailures;
        this.consecutiveFailures = prev + 1;
        const threshold = this.failover.failures_before_switch;
        if (this.consecutiveFailures <= threshold) {
          log.warn(
            `Primary query failed (${this.consecutiveFailures}/${threshold}): ${err.message}`,
          );
          if (this.consecutiveFailures === threshold) {
            if (this.secondary) {
              this._switchTo("secondary");
            } else {
              log.warn(
                `Primary unreachable and no secondary configured — will keep retrying quietly. Set mysql.secondary in config to enable failover.`,
              );
            }
          }
        } else {
          log.debug(`Primary still failing: ${err.message}`);
        }
      } else {
        log.warn(`Secondary query failed: ${err.message}`);
      }
      throw err;
    }
  }

  _withTimeout(p, ms) {
    return Promise.race([
      p,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`query timeout after ${ms}ms`)), ms),
      ),
    ]);
  }

  _switchTo(target) {
    if (this.active === target) return;
    log.info(`Switching active DB: ${this.active} -> ${target}`);
    this.active = target;
    this.consecutiveFailures = 0;
    this._emit();
    if (target === "secondary") this._schedulePrimaryRecheck();
  }

  _schedulePrimaryRecheck() {
    if (this.recheckTimer) return;
    const tick = async () => {
      try {
        const [rows] = await this._withTimeout(
          this.primary.query("SELECT 1 AS ok"),
          this.failover.query_timeout_s * 1000,
        );
        if (rows && rows[0]?.ok === 1) {
          log.info("Primary reachable again");
          clearInterval(this.recheckTimer);
          this.recheckTimer = null;
          this._switchTo("primary");
        }
      } catch (err) {
        log.debug(`Primary still down: ${err.message}`);
      }
    };
    this.recheckTimer = setInterval(tick, this.failover.primary_recheck_s * 1000);
  }

  async close() {
    if (this.recheckTimer) clearInterval(this.recheckTimer);
    await this.primary.end().catch(() => {});
    if (this.secondary) await this.secondary.end().catch(() => {});
  }
}
