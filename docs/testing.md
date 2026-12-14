# Testing a plugin on all three databases

`@xtr-dev/payload-tx/testing`, a second entry point of [`@xtr-dev/payload-tx`](https://github.com/xtr-dev/payload-tx#readme), selects the test database from environment variables and gives every Payload config an empty database of its own. It is written for Vitest.

It imports `@payloadcms/db-sqlite`, `@payloadcms/db-postgres` and `@payloadcms/db-mongodb`, so install all three as dev dependencies, also when you test on one database. Install `mongodb-memory-server` (10 or later) too if you use the in-memory MongoDB.

| Variable | Meaning |
|---|---|
| `DATABASE_ADAPTER` | `sqlite` (default), `postgres` or `mongodb` |
| `DATABASE_URI` | Postgres: required. A connection string whose user may create databases. The tests create their own databases on that server and do not write to the one the string names. MongoDB: optional. When set it must contain `?replicaSet=<name>` in the string itself. A `mongodb+srv://` string that gets the name from DNS is refused. When not set, an in-memory replica set is started. SQLite: not used |

1. Register the global setup. Vitest wants a file with a default export:

   ```ts
   // tests/globalSetup.ts
   export { globalSetup as default } from '@xtr-dev/payload-tx/testing'
   ```

   ```ts
   // vitest.config.ts
   import { defineConfig } from 'vitest/config'

   export default defineConfig({ test: { globalSetup: ['./tests/globalSetup.ts'] } })
   ```

2. Build each test config's database with `testDatabaseAdapter`:

   ```ts
   import type { Payload } from 'payload'

   import { BasePayload, buildConfig } from 'payload'
   import { beforeAll, it } from 'vitest'

   import { expectTransactions, testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'

   let payload: Payload

   beforeAll(async () => {
     const config = buildConfig({
       collections: [],
       db: testDatabaseAdapter({ name: 'orders' }),
       secret: 'test',
       // Without this, Payload starts a `generate:types` process on every init.
       typescript: { autoGenerate: false },
     })
     payload = await new BasePayload().init({ config })
   })

   it('has transactions on every database except default SQLite', () => expectTransactions(payload))
   ```

3. Run the tests per database:

   ```bash
   vitest run
   DATABASE_ADAPTER=mongodb vitest run
   DATABASE_ADAPTER=postgres DATABASE_URI=postgres://postgres:postgres@127.0.0.1:5432/postgres vitest run
   ```

| Export | What it does |
|---|---|
| `testDatabaseAdapter({ name, transactions?, sqlite?, postgres?, mongodb? })` | Returns the adapter for the selected database, on an empty database: a file in a temporary directory, a Postgres database that Payload creates on connect, or a MongoDB database. The name is combined with the process and the Vitest worker, so test files that run in parallel can use the same `name`. Configs with different collections in one test file need different names. `transactions: true` turns transactions on for SQLite too, and `transactions: false` turns them off on every adapter. `sqlite`, `postgres` and `mongodb` are merged over the adapter options, for example `postgres: { schemaName: 'tenant' }`. It sets `PAYLOAD_FORCE_DRIZZLE_PUSH`, without which Payload skips creating the tables of a second instance in the same process. |
| `expectTransactions(payload, { transactions? })` | Throws unless the instance has transactions exactly when `testUsesTransactions` says it should. Call it from one test per suite. Without it, a suite of rollback tests passes on a MongoDB that runs without transactions, because nothing is rolled back and nothing fails. |
| `testUsesTransactions({ transactions? })` | Returns whether an instance built with these options is expected to have transactions: the option when given, otherwise `true` except on SQLite. |
| `testAdapterName()` | Returns `'sqlite'`, `'postgres'` or `'mongodb'` from `DATABASE_ADAPTER`, and throws for another value. |
| `globalSetup` | Prepares the run and returns its teardown. It removes the SQLite directory and drops the run's Postgres databases afterwards. It refuses a MongoDB `DATABASE_URI` without `replicaSet`. On a MongoDB server given through `DATABASE_URI` the run's databases stay, so use a server you throw away. |
| `DATABASE_ADAPTER_ENV`, `DATABASE_URI_ENV` | The names of the two environment variables. |

Postgres and MongoDB runs need the global setup. A SQLite run works without it.

`testDatabaseAdapter` gives the Postgres adapter `lock_timeout=5000`. A write that waits on a lock held by its own request, such as a [`claimUpdate` without `req`](https://github.com/xtr-dev/payload-tx#pass-req-inside-a-hook), then fails after 5 seconds with the database's reason and does not hang the test.
