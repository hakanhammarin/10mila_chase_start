import mysql, { type Pool } from "mysql2/promise";
import {
  MySqlContainer,
  type StartedMySqlContainer,
} from "@testcontainers/mysql";
import type { StartedNetwork } from "testcontainers";
import type { MysqlConnectionConfig } from "../../src/config.js";

export const MYSQL_IMAGE =
  process.env.TEST_MYSQL_IMAGE ?? "mysql:8.0.36";

export interface MysqlFixture {
  container: StartedMySqlContainer;
  connection: MysqlConnectionConfig;
  pool: Pool;
}

export async function startMysqlFixture(
  database: string,
  network?: StartedNetwork,
  networkAlias?: string,
): Promise<MysqlFixture> {
  const pendingContainer = new MySqlContainer(MYSQL_IMAGE)
    .withDatabase(database)
    .withUsername("test")
    .withUserPassword("test");
  if (network) pendingContainer.withNetwork(network);
  if (networkAlias) pendingContainer.withNetworkAliases(networkAlias);

  const container = await pendingContainer.start();

  const connection: MysqlConnectionConfig = {
    host: container.getHost(),
    port: container.getPort(),
    user: container.getUsername(),
    password: container.getUserPassword(),
    database: container.getDatabase(),
  };

  return {
    container,
    connection,
    pool: mysql.createPool(connection),
  };
}

export async function stopMysqlFixture(
  fixture: MysqlFixture | undefined,
): Promise<void> {
  if (!fixture) return;
  await fixture.pool.end().catch(() => undefined);
  await fixture.container.stop().catch(() => undefined);
}

export async function createOlaSchema(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE raceclasses (
      raceClassId INT PRIMARY KEY,
      eventClassId INT NOT NULL,
      relayLeg INT NOT NULL
    )
  `);

  await pool.query(`
    CREATE TABLE entries (
      entryId INT PRIMARY KEY,
      teamName VARCHAR(255) NOT NULL
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE persons (
      personId INT PRIMARY KEY,
      firstName VARCHAR(255),
      familyName VARCHAR(255)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE results (
      bibNumber INT NOT NULL,
      raceClassId INT NOT NULL,
      entryId INT NOT NULL,
      relayPersonId INT NULL,
      allocatedStartTime DATETIME NULL
    )
  `);
}

export async function seedStartlistData(pool: Pool): Promise<void> {
  await pool.query(`
    INSERT INTO raceclasses
      (raceClassId, eventClassId, relayLeg)
    VALUES
      (100, 6, 3),
      (101, 7, 4),
      (102, 6, 4)
  `);

  await pool.query(`
    INSERT INTO entries (entryId, teamName)
    VALUES
      (1, 'OK Linné'),
      (2, 'Södertälje-Nykvarn OF'),
      (3, 'Älvsjö Örby'),
      (4, 'Nulltidslaget'),
      (5, 'Annan klass'),
      (6, 'Annan sträcka')
  `);

  await pool.query(`
    INSERT INTO persons (personId, firstName, familyName)
    VALUES
      (10, 'Anna', 'Andersson'),
      (11, 'Åsa', 'Öberg')
  `);

  await pool.query(`
    INSERT INTO results (
      bibNumber,
      raceClassId,
      entryId,
      relayPersonId,
      allocatedStartTime
    )
    VALUES
      (42, 100, 1, 10,   '2026-05-03 00:10:00'),
      (45, 100, 1, 10,   '2026-05-03 00:10:03'),
      (43, 100, 2, NULL, '2026-05-03 00:10:05'),
      (7,  100, 3, 11,   '2026-05-03 00:10:05'),
      (44, 100, 4, 10,   NULL),
      (99, 101, 5, 10,   '2026-05-03 00:10:01'),
      (88, 102, 6, 10,   '2026-05-03 00:10:02')
  `);
}

export async function createMarkerTable(
  pool: Pool,
  source: "primary" | "secondary",
): Promise<void> {
  await pool.query(`
    CREATE TABLE database_marker (
      source VARCHAR(20) NOT NULL
    )
  `);
  await pool.execute(
    "INSERT INTO database_marker (source) VALUES (?)",
    [source],
  );
}
