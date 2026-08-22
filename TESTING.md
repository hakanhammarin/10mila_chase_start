# Testing

## Prerequisites

- Node.js 20 or newer
- Docker Desktop, Colima, or another Testcontainers-compatible runtime
- `npm install` completed

Verify Docker before running integration tests:

```sh
docker version
```

Both a client and a server section must be shown.

## Commands

```sh
npm run typecheck       # production TypeScript
npm run typecheck:test  # production code plus tests
npm run test:integration
npm test                # all current tests
```

Integration tests run sequentially to keep Docker resource usage predictable.
They use disposable MySQL and Toxiproxy containers and do not connect to an OLA
production database. The first run can be slower while container images are
downloaded.

The MySQL image is pinned to `mysql:8.0.36`. Override it when testing the exact
database version used by OLA:

```sh
TEST_MYSQL_IMAGE=mysql:8.0.40 npm run test:integration
```

## Database behaviour covered

| Behaviour | Expected result |
|---|---|
| Event class and relay leg filtering | Only rows matching both values are returned |
| Ordering | Rows are ordered by start time and then numeric bib |
| Missing runner | The team remains and person columns are `NULL` |
| Missing start time | The row is excluded |
| Cutoff | A row exactly at cutoff is excluded because the SQL uses `<` |
| UTF-8 | Swedish team and runner names are preserved |
| DATETIME | MySQL returns a valid local `Date` value |
| Bound parameters | Parameter text is treated as a value, not executable SQL |
| Query timeout | The timed-out connection is discarded and the pool can query again |
| Failure threshold | Failover happens only after the configured number of failures |
| Primary failure | The current query is retried immediately on secondary |
| Primary recovery | Health checks return the active database to primary |
| Secondary failure | The query rejects and the pool remains marked as failed over |

Warnings from the `db` logger are expected in resilience tests: those tests
deliberately cut database connections through Toxiproxy.

## Test layout

```text
test/integration/
├── mysql-fixture.ts              shared containers, schema, and seed data
├── startlist-query.test.ts       OLA SQL contract
└── database-resilience.test.ts   timeout, failover, and recovery
```

The schema fixture deliberately contains only the OLA columns read by this
application. If the production query starts using another column, update the
fixture and add the corresponding expected behaviour to the tests.
