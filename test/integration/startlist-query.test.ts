import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { RowDataPacket } from "mysql2/promise";
import { FailoverPool } from "../../src/db.js";
import { QUERIES } from "../../src/queries.js";
import {
  createOlaSchema,
  seedStartlistData,
  startMysqlFixture,
  stopMysqlFixture,
  type MysqlFixture,
} from "./mysql-fixture.js";

interface StartlistRow extends RowDataPacket {
  bib: number;
  teamName: string;
  firstName: string | null;
  familyName: string | null;
  allocatedStartTime: Date;
}

let fixture: MysqlFixture | undefined;
let db: FailoverPool | undefined;

before(
  async () => {
    fixture = await startMysqlFixture("ola_query_test");
    await createOlaSchema(fixture.pool);
    await seedStartlistData(fixture.pool);
    db = new FailoverPool({
      mysql: { primary: fixture.connection },
      failover: {
        failures_before_switch: 3,
        query_timeout_s: 3,
        primary_recheck_s: 30,
      },
    });
  },
  { timeout: 120_000 },
);

after(async () => {
  await db?.close();
  await stopMysqlFixture(fixture);
});

function database(): FailoverPool {
  assert.ok(db, "database fixture must be initialized");
  return db;
}

async function startlist(
  eventClassId: number | string = 6,
  relayLeg = 3,
  cutoff = "2026-05-03 00:30:00",
): Promise<StartlistRow[]> {
  return database().query<StartlistRow[]>(QUERIES.startlist, [
    eventClassId,
    relayLeg,
    cutoff,
  ]);
}

test("filters on both event class and relay leg", async () => {
  const rows = await startlist();
  assert.deepEqual(
    rows.map((row) => row.bib),
    [42, 45, 7, 43],
  );
  assert.ok(!rows.some((row) => row.bib === 99), "other class is excluded");
  assert.ok(!rows.some((row) => row.bib === 88), "other leg is excluded");
});

test("orders by start time and then numerically by bib", async () => {
  const rows = await startlist();
  assert.deepEqual(
    rows.map((row) => row.bib),
    [42, 45, 7, 43],
  );
});

test("keeps a team whose runner has not been assigned", async () => {
  const rows = await startlist();
  const team = rows.find((row) => row.bib === 43);
  assert.ok(team);
  assert.equal(team.firstName, null);
  assert.equal(team.familyName, null);
});

test("excludes rows without allocated start time", async () => {
  const rows = await startlist();
  assert.ok(!rows.some((row) => row.bib === 44));
});

test("uses an exclusive cutoff boundary", async () => {
  const rows = await startlist(6, 3, "2026-05-03 00:10:03");
  assert.deepEqual(
    rows.map((row) => row.bib),
    [42],
    "a team exactly at cutoff is excluded because SQL uses <",
  );
});

test("preserves utf8mb4 team and runner names", async () => {
  const rows = await startlist();
  const team = rows.find((row) => row.bib === 7);
  assert.ok(team);
  assert.equal(team.teamName, "Älvsjö Örby");
  assert.equal(team.firstName, "Åsa");
  assert.equal(team.familyName, "Öberg");
});

test("returns MySQL DATETIME values as Date objects", async () => {
  const rows = await startlist();
  const team = rows.find((row) => row.bib === 42);
  assert.ok(team);
  assert.ok(team.allocatedStartTime instanceof Date);
  assert.equal(team.allocatedStartTime.getFullYear(), 2026);
  assert.equal(team.allocatedStartTime.getMonth(), 4);
  assert.equal(team.allocatedStartTime.getDate(), 3);
  assert.equal(team.allocatedStartTime.getHours(), 0);
  assert.equal(team.allocatedStartTime.getMinutes(), 10);
});

test("binds parameters instead of interpreting them as SQL", async () => {
  const rows = await startlist("0 OR 1=1");
  assert.deepEqual(rows, []);
});
