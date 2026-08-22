import mysql from "mysql2/promise";
import { logger } from "./log.js";
import { FailoverConfig, MysqlConnectionConfig } from "./config.js";

const log = logger("db");

type DatabaseName = "primary" | "secondary";

interface DatabaseConfig {
  mysql: {
    primary: MysqlConnectionConfig;
    secondary?: MysqlConnectionConfig;
  };
  failover: FailoverConfig;
}

interface HealthCheckRow extends mysql.RowDataPacket {
  ok: number;
}

type ActiveChangeListener = (active: DatabaseName) => void;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isConfigured(
  config: MysqlConnectionConfig | undefined,
): config is MysqlConnectionConfig {
  return Boolean(config?.host && config.user && config.database);
}

function makePool(
  config: MysqlConnectionConfig,
  queryTimeoutSeconds: number,
): mysql.Pool {
  return mysql.createPool({
    host: config.host,
    port: config.port ?? 3306,
    user: config.user,
    password: config.password,
    database: config.database,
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

export class FailoverPool {
  private readonly primary: mysql.Pool;
  private readonly secondary: mysql.Pool | null;
  private readonly failover: FailoverConfig;

  private active: DatabaseName = "primary";
  private consecutiveFailures = 0;
  private recheckTimer: NodeJS.Timeout | null = null;
  private recheckRunning = false;

  private readonly listeners = new Set<ActiveChangeListener>();

  private closing = false;

  constructor(config: DatabaseConfig) {
    if (!isConfigured(config.mysql.primary)) {
      throw new Error("mysql.primary requires host, user and database");
    }

    this.failover = config.failover;

    this.primary = makePool(
      config.mysql.primary,
      this.failover.query_timeout_s,
    );

    this.secondary = isConfigured(config.mysql.secondary)
      ? makePool(config.mysql.secondary, this.failover.query_timeout_s)
      : null;
  }

  onActiveChange(listener: ActiveChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  isFailedOver(): boolean {
    return this.active === "secondary";
  }

  async query<T extends mysql.RowDataPacket[] = mysql.RowDataPacket[]>(
    sql: string,
    params: mysql.ExecuteValues[] = [],
  ): Promise<T> {
    if (this.active === "secondary") {
      try {
        return await this.executeOn<T>(this.requireSecondary(), sql, params);
      } catch (error) {
        log.warn(`Secondary query failed: ${errorMessage(error)}`);
        throw error;
      }
    }

    try {
      const rows = await this.executeOn<T>(this.primary, sql, params);

      this.consecutiveFailures = 0;
      return rows;
    } catch (error) {
      this.consecutiveFailures++;

      const threshold = this.failover.failures_before_switch;

      log.warn(
        `Primary query failed ` +
          `(${this.consecutiveFailures}/${threshold}): ` +
          errorMessage(error),
      );

      if (this.consecutiveFailures >= threshold && this.secondary) {
        this.switchTo("secondary");

        // Den aktuella klassen behöver inte vänta på nästa poll.
        try {
          return await this.executeOn<T>(this.secondary, sql, params);
        } catch (secondaryError) {
          log.warn(
            `Secondary query failed after failover: ${errorMessage(secondaryError)}`,
          );
          throw secondaryError;
        }
      }

      throw error;
    }
  }

  private async executeOn<T extends mysql.RowDataPacket[]>(
    pool: mysql.Pool,
    sql: string,
    params: mysql.ExecuteValues[],
  ): Promise<T> {
    const [rows] = await pool.execute<T>(
      {
        sql,

        // MySQL2:s operationstimeout. När den löser ut
        // förstörs den berörda anslutningen.
        timeout: this.failover.query_timeout_s * 1000,
      },
      params,
    );

    return rows;
  }

  private requireSecondary(): mysql.Pool {
    if (!this.secondary) {
      throw new Error("Secondary database is not configured");
    }

    return this.secondary;
  }

  private switchTo(target: DatabaseName): void {
    if (this.active === target) return;

    if (target === "primary") this.stopPrimaryRecheck();

    log.info(`Switching active DB: ${this.active} -> ${target}`);

    this.active = target;
    this.consecutiveFailures = 0;
    this.emitActiveChange();

    if (target === "secondary") {
      this.schedulePrimaryRecheck();
    }
  }

  private emitActiveChange(): void {
    for (const listener of this.listeners) {
      try {
        listener(this.active);
      } catch (error) {
        log.warn(`Active-change listener failed: ${errorMessage(error)}`);
      }
    }
  }

  private schedulePrimaryRecheck(): void {
    if (this.recheckTimer || this.closing) return;

    const intervalMs = this.failover.primary_recheck_s * 1000;

    const check = async (): Promise<void> => {
      // Hindrar överlappande hälsokontroller.
      if (this.recheckRunning || this.closing) return;

      this.recheckRunning = true;

      try {
        const rows = await this.executeOn<HealthCheckRow[]>(
          this.primary,
          "SELECT 1 AS ok",
          [],
        );

        if (!this.closing && rows[0]?.ok === 1) {
          log.info("Primary reachable again");
          this.switchTo("primary");
        }
      } catch (error) {
        log.debug(`Primary still down: ${errorMessage(error)}`);
      } finally {
        this.recheckRunning = false;
      }
    };

    this.recheckTimer = setInterval(() => {
      void check();
    }, intervalMs);
  }

  private stopPrimaryRecheck(): void {
    if (!this.recheckTimer) return;

    clearInterval(this.recheckTimer);
    this.recheckTimer = null;
  }

  async close(): Promise<void> {
    this.closing = true;
    this.stopPrimaryRecheck();

    const closingPools = [this.primary.end()];
    if (this.secondary) closingPools.push(this.secondary.end());
    await Promise.allSettled(closingPools);
  }
}
