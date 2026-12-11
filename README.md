# @xtr-dev/payload-tx

Database transaction helpers for authors of Payload CMS 3 plugins. They answer four questions a plugin keeps running into, the same way on Postgres, SQLite and MongoDB:

- Is this request inside an open transaction? (`getTransactionID`, `hasActiveTransaction`)
- How do I make a statement of my own part of that transaction? (`getTransactionSession`, `executeSqlUpdate`)
- How do I change a document only if nobody else changed it first? (`claimUpdate`)
- How do I run something after the transaction has committed, and not at all if it is rolled back? (`runAfterCommit`, `deferUntilCommitted`, `withoutTransaction`)

`@xtr-dev/payload-tx/testing` has the test setup that goes with them: one set of environment variables to pick the database, and an empty database per test config.

Payload has no public API for any of this, so the helpers read parts of the database adapters that Payload does not document. [What it depends on inside Payload](#what-it-depends-on-inside-payload) lists each one and the test that fails when it changes.

**v0.x**: minor versions may contain breaking changes until 1.0.

## Install

```bash
pnpm add @xtr-dev/payload-tx
```

Requires `payload` `^3.37.0`. CI runs the tests on Payload 3.37.0 and on the version in the lockfile (3.96.0), each on SQLite, Postgres and a MongoDB replica set.

A plugin should list it under `dependencies`, so a host application does not have to install it.

## Example

A hook that claims a document for processing and starts the work once the document is really stored:

```ts
import type { CollectionAfterChangeHook } from 'payload'

import { claimUpdate, deferUntilCommitted } from '@xtr-dev/payload-tx'

export const startExport: CollectionAfterChangeHook = async ({ doc, req }) => {
  // Of several requests that see the export as pending, one gets `true`.
  const claimed = await claimUpdate(req.payload, {
    collection: 'exports',
    id: doc.id,
    onlyIf: { status: 'pending' },
    set: { status: 'running' },
    req,
  })
  if (!claimed) {
    return doc
  }

  const run = (workReq: typeof req) => runExport(doc.id, workReq)

  // Inside a transaction: `run` starts after the commit, with a request that is not part
  // of the transaction, and never starts if the operation is rolled back.
  const deferred = await deferUntilCommitted(req.payload, req, run)
  if (!deferred) {
    // No transaction (SQLite by default, MongoDB without a replica set): the document is
    // already stored, so run now.
    await run(req)
  }
  return doc
}
```

## Is this request in a transaction?

```ts
getTransactionID(req, payload?): Promise<number | string | undefined>
hasActiveTransaction(req, payload?): Promise<boolean>
```

`req.transactionID` does not answer the question by itself. Besides an id it can hold a promise for the id, a promise for `null` (an adapter without transactions), an empty object (Payload's data loader rewrites the field after a request has populated a relationship) or the id of a transaction that has ended. `getTransactionID` returns an id only when it is a string or number and the adapter still lists that transaction as open.

`req` may be a full `PayloadRequest` or a partial one such as `{ transactionID }`. A partial request has no `req.payload` to find the adapter with, so pass `payload` as the second argument. Without either, the id is returned unchecked.

| Adapter | When a Local API operation has a transaction |
|---|---|
| Postgres | Always, unless the adapter was given `transactionOptions: false` |
| MongoDB | When the server is a replica set and the connection string names it (`?replicaSet=rs0`). Without `replicaSet` in the URL the adapter runs without transactions and reports nothing |
| SQLite | Only when the adapter was given `transactionOptions` |
| Other adapters | Unknown to this library. An adapter without a `sessions` registry is taken at its word: a string or number id counts as open |

## Joining the transaction with your own statement

```ts
getTransactionSession(payload, req): Promise<unknown | undefined>
```

Returns the handle of the request's open transaction: the Drizzle transaction on Postgres and SQLite, the `ClientSession` on MongoDB (pass it as `{ session }` to a Mongoose model). Returns `undefined` when the request has no open transaction, and your statement then runs and commits on its own.

On Postgres a statement that should have joined the transaction but did not cannot see what the transaction wrote, and waits for rows the transaction has locked.

### SQL building blocks

For a conditional statement that `claimUpdate` cannot express, such as a counter:

```ts
import { executeSqlUpdate, resolveSqlTable, sqlIdLiteral, sqlLiteral, toSnakeCase } from '@xtr-dev/payload-tx'

const table = resolveSqlTable(payload, toSnakeCase('products'), ['id', 'stock'])
if (table) {
  const taken = await executeSqlUpdate(
    payload,
    `UPDATE ${table} SET "stock" = "stock" - ${sqlLiteral(units)} WHERE "id" = ${sqlIdLiteral(id)} AND "stock" >= ${sqlLiteral(units)} RETURNING "id"`,
    req,
  )
}
```

- `resolveSqlTable(payload, defaultTableName, columns?)` returns the quoted table name, with the Postgres schema when the adapter uses one, or `undefined` when the adapter is not a Drizzle adapter or the table or a column is missing. A collection with a custom `dbName` is found under its default name. Localized fields and fields with `hasMany` are stored in other tables, so asking for their column returns `undefined`.
- `executeSqlUpdate(payload, sql, req?)` runs one `UPDATE … RETURNING` statement in the request's transaction, or on its own without one, and returns whether a row changed. It throws on MongoDB.
- `sqlIdentifier`, `sqlIdLiteral` and `sqlLiteral` quote names, ids and values. The adapter's `execute` takes SQL text without parameters, so these are the only way a value should get into a statement. `sqlIdLiteral` refuses text ids with characters other than letters, digits, `_` and `-`.
- `toSnakeCase` is the conversion Payload uses for table and column names.

Only Postgres and SQLite through `@payloadcms/db-postgres` and `@payloadcms/db-sqlite` are tested. Payload's other Drizzle adapters (Vercel Postgres, D1) have the same internals but are not covered by the tests.

## Changing a document only if it is unchanged

```ts
claimUpdate(payload, { collection, id, set, onlyIf?, req? }): Promise<boolean>
```

Sets the fields in `set` if every field in `onlyIf` currently equals the given value, in one atomic statement. Returns `true` when it changed the document and `false`, having written nothing, when a condition did not hold or the document does not exist. Of several callers racing on the same condition, where `set` makes the condition false, one gets `true`.

```ts
// Give a flag back once, however many cancellations arrive together.
const released = await claimUpdate(payload, {
  collection: 'orders',
  id: orderId,
  onlyIf: { inventoryReduced: true },
  set: { inventoryReduced: false },
  req,
})

// Compare-and-swap on a value that was read earlier.
const fired = await claimUpdate(payload, {
  collection: 'triggers',
  id: trigger.id,
  onlyIf: { lastFiredAt: trigger.lastFiredAt ?? null },
  set: { lastFiredAt: new Date() },
  req,
})
```

What it accepts:

- Conditions are equalities. A range condition ("older than") is written as compare-and-swap on the value you read, as above.
- Values are `string`, `number`, `boolean`, `Date` (or a date string, for a date field) and `null`. In `onlyIf`, `null` matches an empty field, which on MongoDB includes a field that was never stored.
- Fields must be top-level `checkbox`, `date`, `number`, `text`, `textarea`, `email`, `code`, `select` or `radio` fields, not localized and without `hasMany`. Anything else throws before the database is touched, because it is stored in another table or in a shape that differs per adapter.

What it does not do: it runs no hooks, access control or validation and creates no version. `updatedAt` is set to the current time unless `set` gives it a value.

| Adapter | How | With `req` in a transaction |
|---|---|---|
| Postgres | One `UPDATE … WHERE id = … AND <conditions> RETURNING id` through the adapter's `execute` | Joins it. A second transaction claiming the same document waits for the first to end, then gets `false` if the first committed |
| SQLite | The same statement | Joins it. SQLite has one writing transaction per database at a time |
| MongoDB | `payload.db.updateOne` with the conditions in `where`, which the adapter runs as one `findOneAndUpdate` | Joins it. A second transaction claiming the same document is refused by MongoDB with a write conflict, which `claimUpdate` throws |
| Other | Throws `AtomicUpdateUnavailableError` before writing | |

`AtomicUpdateUnavailableError` is also thrown on a Drizzle adapter when the collection's table or a field's column cannot be found. Catch it if a weaker fallback (read, then write) is acceptable for your case. `claimUpdate` has no silent fallback, because with one two callers can both be told they won.

### Why not Payload's own conditional update?

`payload.db.updateOne({ where })` is atomic on MongoDB on every supported version, and `claimUpdate` uses it there. On the Drizzle adapters it selects the matching row and updates it in a second statement. `@payloadcms/drizzle` 3.90.0 added `options: { atomic: true }`, which does the update in one statement, but 3.89.0 and earlier ignore the option and fall back to the two statements without an error. A library that supports Payload from 3.37.0 cannot tell the two apart at run time, so `claimUpdate` sends its own statement on Postgres and SQLite.

## Running work after the commit

A hook runs inside the transaction of the operation that fired it. Work with an effect outside the database (an email, a webhook, a queued job) should wait until the data is committed, and anything that opens its own transaction cannot see the uncommitted rows at all.

```ts
runAfterCommit(payload, transactionID, run, onDropped?): void
deferUntilCommitted(payload, req, work): Promise<{ completion: Promise<T | null> } | undefined>
withoutTransaction(req): PayloadRequest
```

`runAfterCommit` registers `run` for a transaction id from `getTransactionID`:

- After the commit, the callbacks of that transaction run one after another in the order they were registered, and `commitTransaction` resolves when they are done. An operation therefore still returns after its deferred work, as it would without a transaction.
- On a rollback, or a commit that throws, `run` is never called and `onDropped` is called instead.
- A callback that throws is logged with `payload.logger.error`. The commit has already happened, so the error does not reach the operation.

`deferUntilCommitted` wraps that for callers who need the result. It returns `undefined`, without calling `work`, when `req` is not in an open transaction; the caller then runs the work itself. Otherwise `work` receives `withoutTransaction(req)` after the commit, and `completion` resolves to its result, resolves to `null` after a rollback, or rejects with the error `work` threw.

`withoutTransaction(req)` returns a view of the request with its own `transactionID` slot (empty) and its own data loader. Operations given the view open and commit their own transactions. Everything else (user, locale, context) is shared with the original request. Use it for work that runs after the request's transaction ended, or for pieces of work that run at the same time: MongoDB rejects concurrent commands on one transaction. On SQLite with transactions, do not write through the view while the request's transaction is still open, because the database allows one writer and the write waits for the transaction that is waiting for your hook.

Payload has no after-commit event, so the first `runAfterCommit` for a Payload instance replaces `payload.db.commitTransaction` and `payload.db.rollbackTransaction` with wrappers. Two safeguards cover the cases the wrappers cannot see:

- A transaction that the adapter no longer holds when it is committed (Payload's adapters return quietly in that case) counts as not committed, and its callbacks are dropped.
- A transaction that disappears from the adapter's registry without passing through the wrappers, because host code called a saved reference to the original method or ended it on the database client, is found by a check that runs every 2 seconds while callbacks are pending. Whether it was committed can no longer be told. The callbacks are run, with a warning in the log, because lost follow-up work is harder to notice than work that fails on a missing document.

All copies of the library in a process share the pending callbacks and wrap an adapter once. A bundler can load it twice, and two plugins can each bring a copy.

## Testing against all three databases

`@xtr-dev/payload-tx/testing` needs `@payloadcms/db-sqlite`, `@payloadcms/db-postgres` and `@payloadcms/db-mongodb` installed, and `mongodb-memory-server` if you use the in-memory MongoDB.

| Variable | Meaning |
|---|---|
| `DATABASE_ADAPTER` | `sqlite` (default), `postgres` or `mongodb` |
| `DATABASE_URI` | Postgres: required, a connection string whose user may create databases. The database it names is only connected to. MongoDB: optional; when set it must contain `?replicaSet=<name>`, when not set an in-memory replica set is started. SQLite: not used |

Register the global setup with a one-line file, because Vitest wants a default export:

```ts
// tests/globalSetup.ts
export { globalSetup as default } from '@xtr-dev/payload-tx/testing'
```

```ts
// vitest.config.ts
export default defineConfig({ test: { globalSetup: ['./tests/globalSetup.ts'] } })
```

Then build each test config's database with `testDatabaseAdapter`:

```ts
import { expectTransactions, testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'

const config = buildConfig({
  db: testDatabaseAdapter({ name: 'orders' }),
  typescript: { autoGenerate: false },
  // ...
})

it('runs on a database with transactions', () => expectTransactions(payload))
```

- `testDatabaseAdapter({ name, transactions?, sqlite?, postgres?, mongodb? })` gives every config an empty database of its own: a file in a temporary directory, a Postgres database that Payload creates on connect, or a MongoDB database. The name is combined with the process and Vitest worker, so test files running in parallel can use the same `name`. `transactions: true` turns transactions on for SQLite too; `transactions: false` turns them off on every adapter. `sqlite`, `postgres` and `mongodb` are merged over the adapter options, for example `postgres: { schemaName: 'tenant' }`. It sets `PAYLOAD_FORCE_DRIZZLE_PUSH`, without which Payload skips creating the tables of a second instance in the same process.
- `expectTransactions(payload, { transactions? })` throws unless the instance has transactions exactly when the setup says it should. Call it from one test per suite. It is what turns "MongoDB quietly ran without transactions, and every rollback test passed anyway" into a failure. The global setup also refuses a MongoDB `DATABASE_URI` without `replicaSet`.
- `testUsesTransactions({ transactions? })` and `testAdapterName()` are for assertions that differ per database.
- `globalSetup` removes the SQLite directory and drops the run's Postgres databases afterwards. On a MongoDB server given through `DATABASE_URI` the run's databases stay, so use a server you throw away.

The Postgres adapter is given `lock_timeout=5000`, so a write that waits on a lock held by its own request fails after 5 seconds with the reason, instead of hanging the test.

## What it depends on inside Payload

None of the following is public API. Each has a test that fails when it changes, and CI runs those tests on the oldest and newest supported Payload.

| Internal | Used by | Test that pins it |
|---|---|---|
| `payload.db.sessions`: open transactions by id. An object with the Drizzle transaction in `db` (Drizzle adapters) or the `ClientSession` with `inTransaction()` (MongoDB) | `getTransactionID`, `hasActiveTransaction`, `getTransactionSession`, the after-commit safeguards, `expectTransactions` | `tests/transaction.spec.ts`, "finds open transactions in the registry the adapter keeps" and "reports a transaction from when it is opened until it ends" |
| `req.transactionID` holding a promise of `null` or `{}` when there is no transaction | `getTransactionID` | `tests/transaction.spec.ts`, "is not misled by what the data loader leaves…" |
| `payload.db.execute({ db, drizzle, raw })` returning `{ rows }`, and `drizzle`, `tableNameMap`, `tables`, `schemaName` on Drizzle adapters | `resolveSqlTable`, `executeSqlUpdate`, `claimUpdate` | `tests/sql.spec.ts`, `tests/claimUpdate.spec.ts` |
| `payload.db.updateOne({ where })` being one `findOneAndUpdate` on MongoDB and returning `null` when nothing matched | `claimUpdate` | `tests/claimUpdate.spec.ts`, "lets exactly one of several simultaneous callers win" |
| Payload calling `payload.db.commitTransaction` / `rollbackTransaction` as properties of the adapter when it ends a transaction, not through a reference taken earlier | `runAfterCommit`, `deferUntilCommitted` | `tests/afterCommit.spec.ts`, "runs the work once the operation that registered it has committed, before that operation returns" |
| `getDataLoader` and `isolateObjectProperty` exported from `payload`, and the data loader writing a read's transaction onto its own request | `withoutTransaction` | `tests/afterCommit.spec.ts`, "populates relationships with a data loader of its own" |

## Not included

- A warning at startup when the database has no transactions.
- Undoing work that already happened when a later step fails on a database without transactions.
- Conditions other than equality in `claimUpdate`, and fields in groups, arrays, blocks or locales.

## Development

```bash
pnpm install
pnpm test             # SQLite
pnpm test:mongo       # in-memory replica set, or the server in DATABASE_URI
pnpm test:postgres    # needs DATABASE_URI
pnpm typecheck && pnpm lint
pnpm test:pack        # build, pack and import every published export
```

Local servers for the last two:

```bash
docker run -d --name tx-postgres -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55432:5432 postgres:16
DATABASE_URI=postgres://postgres:postgres@127.0.0.1:55432/postgres pnpm test:postgres

# The member address must be the one the tests connect to, hence the same port inside and out.
docker run -d --name tx-mongo --ulimit nofile=64000 -p 127.0.0.1:57017:57017 mongo:7 --replSet rs0 --bind_ip_all --port 57017
docker exec tx-mongo mongosh --port 57017 --quiet --eval 'rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "127.0.0.1:57017" }] })'
DATABASE_URI='mongodb://127.0.0.1:57017/?replicaSet=rs0' pnpm test:mongo
```

Releases are cut with the manual "Release" workflow, which derives the version and `CHANGELOG.md` from the conventional-commit titles of merged pull requests.

## License

MIT
