import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

export interface MysqlConnectionConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

export interface FailoverConfig {
  failures_before_switch: number;
  query_timeout_s: number;
  primary_recheck_s: number;
}

export interface ClassConfig {
  label: string;
  eventClassId: number;
  relayLeg: number;
  cutoff: string;
}

export interface ReplayConfig {
  enabled: boolean;
  first_start_offset_s: number;
}

export interface AppConfig {
  mysql: {
    primary: MysqlConnectionConfig;
    secondary?: MysqlConnectionConfig;
  };
  failover: FailoverConfig;
  classes: ClassConfig[];
  replay: ReplayConfig;
  poll_interval_s: number;
  http_port: number;
  pps: number;
  imminent_threshold_s: number;
  __source: string;
}

type UnknownRecord = Record<string, unknown>;

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

function readYaml(filePath: string): unknown {
  return yaml.load(fs.readFileSync(filePath, "utf8"));
}

export function loadConfig(): AppConfig {
  const explicit = process.env.CHASE_START_CONFIG;
  const candidates = [
    explicit,
    path.join(root, "config.yml"),
    path.join(root, "config.yaml"),
    "/etc/chase_start/config.yml",
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return withDefaults(readYaml(candidate), candidate);
    }
  }

  throw new Error(
    `No config found. Looked in: ${candidates.join(", ")}. Copy config.example.yml to config.yml and fill in DB credentials + classes.`,
  );
}

function withDefaults(value: unknown, source: string): AppConfig {
  const raw = requireRecord(value, "config");
  assertKnownKeys(raw, "config", [
    "mysql",
    "poll_interval_s",
    "http_port",
    "failover",
    "pps",
    "imminent_threshold_s",
    "replay",
    "classes",
  ]);

  const mysqlRaw = requireRecord(raw.mysql, "config.mysql");
  assertKnownKeys(mysqlRaw, "config.mysql", ["primary", "secondary"]);

  const primary = parseMysqlConnection(mysqlRaw.primary, "config.mysql.primary");
  const secondary = parseSecondaryMysql(mysqlRaw.secondary);
  const mysqlConfig: AppConfig["mysql"] = { primary };
  if (secondary) mysqlConfig.secondary = secondary;

  const failoverRaw = optionalRecord(raw.failover, "config.failover");
  assertKnownKeys(failoverRaw, "config.failover", [
    "failures_before_switch",
    "query_timeout_s",
    "primary_recheck_s",
  ]);

  const replayRaw = optionalRecord(raw.replay, "config.replay");
  assertKnownKeys(replayRaw, "config.replay", [
    "enabled",
    "first_start_offset_s",
  ]);

  return {
    __source: source,
    mysql: mysqlConfig,
    poll_interval_s: positiveNumber(
      raw.poll_interval_s,
      60,
      "config.poll_interval_s",
    ),
    http_port: integerInRange(
      raw.http_port,
      8081,
      1,
      65_535,
      "config.http_port",
    ),
    pps: positiveNumber(raw.pps, 30, "config.pps"),
    imminent_threshold_s: nonNegativeNumber(
      raw.imminent_threshold_s,
      5,
      "config.imminent_threshold_s",
    ),
    failover: {
      failures_before_switch: integerInRange(
        failoverRaw.failures_before_switch,
        3,
        1,
        Number.MAX_SAFE_INTEGER,
        "config.failover.failures_before_switch",
      ),
      query_timeout_s: positiveNumber(
        failoverRaw.query_timeout_s,
        3,
        "config.failover.query_timeout_s",
      ),
      primary_recheck_s: positiveNumber(
        failoverRaw.primary_recheck_s,
        30,
        "config.failover.primary_recheck_s",
      ),
    },
    replay: {
      enabled: booleanWithDefault(
        replayRaw.enabled,
        false,
        "config.replay.enabled",
      ),
      first_start_offset_s: nonNegativeNumber(
        replayRaw.first_start_offset_s,
        30,
        "config.replay.first_start_offset_s",
      ),
    },
    classes: parseClasses(raw.classes),
  };
}

function parseMysqlConnection(
  value: unknown,
  fieldPath: string,
): MysqlConnectionConfig {
  const raw = requireRecord(value, fieldPath);
  assertKnownKeys(raw, fieldPath, [
    "host",
    "port",
    "user",
    "password",
    "database",
  ]);

  return {
    host: nonEmptyString(raw.host, `${fieldPath}.host`),
    port: integerInRange(
      raw.port,
      3306,
      1,
      65_535,
      `${fieldPath}.port`,
    ),
    user: nonEmptyString(raw.user, `${fieldPath}.user`),
    password: stringValue(raw.password, `${fieldPath}.password`),
    database: nonEmptyString(raw.database, `${fieldPath}.database`),
  };
}

function parseSecondaryMysql(
  value: unknown,
): MysqlConnectionConfig | undefined {
  if (value === undefined || value === null) return undefined;

  const raw = requireRecord(value, "config.mysql.secondary");
  assertKnownKeys(raw, "config.mysql.secondary", [
    "host",
    "port",
    "user",
    "password",
    "database",
  ]);

  // An empty host is the documented way to disable the secondary database.
  if (raw.host === "") return undefined;

  return parseMysqlConnection(raw, "config.mysql.secondary");
}

function parseClasses(value: unknown): ClassConfig[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("config.classes must be a non-empty array");
  }

  const classes = value.map((item, index): ClassConfig => {
    const fieldPath = `config.classes[${index}]`;
    const raw = requireRecord(item, fieldPath);
    assertKnownKeys(raw, fieldPath, [
      "label",
      "eventClassId",
      "relayLeg",
      "cutoff",
    ]);

    const cutoff = nonEmptyString(raw.cutoff, `${fieldPath}.cutoff`);
    validateCutoff(cutoff, `${fieldPath}.cutoff`);

    return {
      label: nonEmptyString(raw.label, `${fieldPath}.label`),
      eventClassId: positiveInteger(
        raw.eventClassId,
        `${fieldPath}.eventClassId`,
      ),
      relayLeg: positiveInteger(raw.relayLeg, `${fieldPath}.relayLeg`),
      cutoff,
    };
  });

  const seenKeys = new Set<string>();
  for (const config of classes) {
    const key = classKey(config);
    if (seenKeys.has(key)) {
      throw new Error(`config.classes contains duplicate class key "${key}"`);
    }
    seenKeys.add(key);
  }

  return classes;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, fieldPath: string): UnknownRecord {
  if (!isRecord(value)) {
    throw new Error(`${fieldPath} must be an object`);
  }
  return value;
}

function optionalRecord(value: unknown, fieldPath: string): UnknownRecord {
  return value === undefined ? {} : requireRecord(value, fieldPath);
}

function assertKnownKeys(
  value: UnknownRecord,
  fieldPath: string,
  allowedKeys: readonly string[],
): void {
  const allowed = new Set(allowedKeys);
  const unknownKey = Object.keys(value).find((key) => !allowed.has(key));
  if (unknownKey) {
    throw new Error(`${fieldPath}.${unknownKey} is not a supported setting`);
  }
}

function stringValue(value: unknown, fieldPath: string): string {
  if (typeof value !== "string") {
    throw new Error(`${fieldPath} must be a string`);
  }
  return value;
}

function nonEmptyString(value: unknown, fieldPath: string): string {
  const result = stringValue(value, fieldPath).trim();
  if (!result) throw new Error(`${fieldPath} must not be empty`);
  return result;
}

function finiteNumber(value: unknown, fieldPath: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${fieldPath} must be a finite number`);
  }
  return value;
}

function positiveNumber(
  value: unknown,
  fallback: number,
  fieldPath: string,
): number {
  const result = value === undefined ? fallback : finiteNumber(value, fieldPath);
  if (result <= 0) throw new Error(`${fieldPath} must be greater than 0`);
  return result;
}

function nonNegativeNumber(
  value: unknown,
  fallback: number,
  fieldPath: string,
): number {
  const result = value === undefined ? fallback : finiteNumber(value, fieldPath);
  if (result < 0) throw new Error(`${fieldPath} must be 0 or greater`);
  return result;
}

function integerInRange(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  fieldPath: string,
): number {
  const result = value === undefined ? fallback : finiteNumber(value, fieldPath);
  if (!Number.isInteger(result) || result < min || result > max) {
    throw new Error(`${fieldPath} must be an integer from ${min} to ${max}`);
  }
  return result;
}

function positiveInteger(value: unknown, fieldPath: string): number {
  if (value === undefined) throw new Error(`${fieldPath} is required`);
  return integerInRange(
    value,
    1,
    1,
    Number.MAX_SAFE_INTEGER,
    fieldPath,
  );
}

function booleanWithDefault(
  value: unknown,
  fallback: boolean,
  fieldPath: string,
): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    throw new Error(`${fieldPath} must be a boolean`);
  }
  return value;
}

function validateCutoff(value: string, fieldPath: string): void {
  const match =
    /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value);
  if (!match) {
    throw new Error(
      `${fieldPath} must use the format "YYYY-MM-DD HH:MM:SS"`,
    );
  }

  const parts = match.slice(1).map(Number);
  const [year, month, day, hour, minute, second] = parts;
  if (
    year === undefined ||
    month === undefined ||
    day === undefined ||
    hour === undefined ||
    minute === undefined ||
    second === undefined
  ) {
    throw new Error(`${fieldPath} contains an invalid date`);
  }

  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    throw new Error(`${fieldPath} contains an invalid date`);
  }
}

// Stable identifier used in the URL ?class=... param and as the SSE channel
// key. Encodes the (eventClassId, relayLeg) pair the operator picked.
export function classKey(config: ClassConfig): string {
  return `${config.eventClassId}-${config.relayLeg}`;
}
