import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { RowDataPacket } from "mysql2/promise";
import {
  ToxiProxyContainer,
  type CreatedProxy,
  type StartedToxiProxyContainer,
} from "@testcontainers/toxiproxy";
import {
  Network,
  type StartedNetwork,
} from "testcontainers";
import { FailoverPool } from "../../src/db.js";
import type { MysqlConnectionConfig } from "../../src/config.js";
import {
  createMarkerTable,
  startMysqlFixture,
  stopMysqlFixture,
  type MysqlFixture,
} from "./mysql-fixture.js";

interface MarkerRow extends RowDataPacket {
  source: "primary" | "secondary";
}

interface HealthRow extends RowDataPacket {
  ok: number;
}

let network: StartedNetwork | undefined;
let toxiproxy: StartedToxiProxyContainer | undefined;
let primaryProxy: CreatedProxy | undefined;
let secondaryProxy: CreatedProxy | undefined;
let primary: MysqlFixture | undefined;
let secondary: MysqlFixture | undefined;

before(
  async () => {
    network = await new Network().start();
    primary = await startMysqlFixture("primary_test", network, "primary-db");
    secondary = await startMysqlFixture(
      "secondary_test",
      network,
      "secondary-db",
    );
    await createMarkerTable(primary.pool, "primary");
    await createMarkerTable(secondary.pool, "secondary");

    toxiproxy = await new ToxiProxyContainer(
      "ghcr.io/shopify/toxiproxy:2.12.0",
    )
      .withNetwork(network)
      .start();
    primaryProxy = await toxiproxy.createProxy({
      name: "primary-mysql",
      upstream: "primary-db:3306",
    });
    secondaryProxy = await toxiproxy.createProxy({
      name: "secondary-mysql",
      upstream: "secondary-db:3306",
    });
  },
  { timeout: 180_000 },
);

after(async () => {
  await toxiproxy?.stop().catch(() => undefined);
  await stopMysqlFixture(primary);
  await stopMysqlFixture(secondary);
  await network?.stop().catch(() => undefined);
});

function fixtures(): {
  primary: MysqlFixture;
  secondary: MysqlFixture;
  primaryProxy: CreatedProxy;
  secondaryProxy: CreatedProxy;
} {
  assert.ok(primary, "primary fixture must be initialized");
  assert.ok(secondary, "secondary fixture must be initialized");
  assert.ok(primaryProxy, "primary proxy must be initialized");
  assert.ok(secondaryProxy, "secondary proxy must be initialized");
  return { primary, secondary, primaryProxy, secondaryProxy };
}

function throughProxy(
  fixture: MysqlFixture,
  proxy: CreatedProxy,
): MysqlConnectionConfig {
  return {
    ...fixture.connection,
    host: proxy.host,
    port: proxy.port,
  };
}

test("destroys a timed-out connection and lets the pool recover", async () => {
  const { primary: primaryFixture, primaryProxy: proxy } = fixtures();
  const database = new FailoverPool({
    mysql: { primary: throughProxy(primaryFixture, proxy) },
    failover: {
      failures_before_switch: 3,
      query_timeout_s: 0.2,
      primary_recheck_s: 30,
    },
  });

  try {
    await assert.rejects(
      database.query<RowDataPacket[]>("SELECT SLEEP(2) AS slept"),
    );

    const rows = await database.query<HealthRow[]>("SELECT 1 AS ok");
    assert.equal(rows[0]?.ok, 1);
    assert.equal(database.isFailedOver(), false);
  } finally {
    await database.close();
  }
});

test("waits for the configured failure threshold before failover", async () => {
  const {
    primary: primaryFixture,
    secondary: secondaryFixture,
    primaryProxy: primaryNetwork,
    secondaryProxy: secondaryNetwork,
  } = fixtures();
  const database = new FailoverPool({
    mysql: {
      primary: throughProxy(primaryFixture, primaryNetwork),
      secondary: throughProxy(secondaryFixture, secondaryNetwork),
    },
    failover: {
      failures_before_switch: 2,
      query_timeout_s: 1,
      primary_recheck_s: 30,
    },
  });

  try {
    await primaryNetwork.setEnabled(false);

    await assert.rejects(
      database.query<MarkerRow[]>("SELECT source FROM database_marker"),
    );
    assert.equal(database.isFailedOver(), false);

    const rows = await database.query<MarkerRow[]>(
      "SELECT source FROM database_marker",
    );
    assert.equal(rows[0]?.source, "secondary");
    assert.equal(database.isFailedOver(), true);
  } finally {
    await primaryNetwork.setEnabled(true).catch(() => undefined);
    await database.close();
  }
});

test(
  "uses primary, fails over, returns to primary, and reports secondary failure",
  { timeout: 60_000 },
  async () => {
    const {
      primary: primaryFixture,
      secondary: secondaryFixture,
      primaryProxy: primaryNetwork,
      secondaryProxy: secondaryNetwork,
    } = fixtures();
    const changes: string[] = [];
    const database = new FailoverPool({
      mysql: {
        primary: throughProxy(primaryFixture, primaryNetwork),
        secondary: throughProxy(secondaryFixture, secondaryNetwork),
      },
      failover: {
        failures_before_switch: 1,
        query_timeout_s: 1,
        primary_recheck_s: 0.25,
      },
    });
    database.onActiveChange((active) => changes.push(active));

    try {
      const initial = await database.query<MarkerRow[]>(
        "SELECT source FROM database_marker",
      );
      assert.equal(initial[0]?.source, "primary");
      assert.equal(database.isFailedOver(), false);

      await primaryNetwork.setEnabled(false);
      const failedOver = await database.query<MarkerRow[]>(
        "SELECT source FROM database_marker",
      );
      assert.equal(failedOver[0]?.source, "secondary");
      assert.equal(database.isFailedOver(), true);
      assert.deepEqual(changes, ["secondary"]);

      await primaryNetwork.setEnabled(true);
      await waitUntil(
        () => !database.isFailedOver(),
        10_000,
        "database did not return to primary",
      );
      const recovered = await database.query<MarkerRow[]>(
        "SELECT source FROM database_marker",
      );
      assert.equal(recovered[0]?.source, "primary");
      assert.deepEqual(changes, ["secondary", "primary"]);

      await primaryNetwork.setEnabled(false);
      const secondFailover = await database.query<MarkerRow[]>(
        "SELECT source FROM database_marker",
      );
      assert.equal(secondFailover[0]?.source, "secondary");

      await secondaryNetwork.setEnabled(false);
      await assert.rejects(
        database.query<MarkerRow[]>("SELECT source FROM database_marker"),
      );
      assert.equal(database.isFailedOver(), true);
    } finally {
      await primaryNetwork.setEnabled(true).catch(() => undefined);
      await secondaryNetwork.setEnabled(true).catch(() => undefined);
      await database.close();
    }
  },
);

async function waitUntil(
  condition: () => boolean,
  timeoutMs: number,
  message: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
