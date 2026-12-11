# @xtr-dev/payload-tx

Database transaction helpers for authors of Payload CMS 3 plugins. They answer five questions a plugin keeps running into, the same way on Postgres, SQLite and MongoDB:

- Does this database have transactions at all, and does the host know when it has not? (`supportsTransactions`, `warnIfNoTransactions`)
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

Requires `payload` `^3.37.0`. CI runs the tests on Payload 3.37.0 and on the version in the lockfile (3.96.0), each on SQLite, Postgres, a MongoDB replica set and a MongoDB server without one. After-commit work is safest on Payload 3.95.0 or later, see [When a commit is not a commit](#when-a-commit-is-not-a-commit).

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
  const deferral = await deferUntilCommitted(req.payload, req, run)
  if (deferral.status === 'no-transaction') {
    // No transaction (SQLite by default, MongoDB without a replica set): the document is
    // already stored, so run now.
    await run(req)
  }
  return doc
}
```

## Argument order

Every helper takes the Payload instance first. Those that look at a request take it second: `(payload, req, …)`. The helpers throw a `TypeError` when the first argument is not a Payload instance.

## Is this request in a transaction?

```ts
getTransactionID(payload, req): Promise<number | string | undefined>
hasActiveTransaction(payload, req): Promise<boolean>
```

`req.transactionID` does not answer the question by itself. Besides an id it can hold a promise for the id, a promise for `null` (an adapter without transactions), an empty object (Payload's data loader rewrites the field after a request has populated a relationship) or the id of a transaction that has ended. `getTransactionID` returns an id only when it is a string or number and the adapter of `payload` still lists that transaction as open.

`req` may be a full `PayloadRequest`, a partial one such as `{ transactionID }`, or `undefined`.

| Adapter | When a Local API operation has a transaction |
|---|---|
| Postgres | Always, unless the adapter was given `transactionOptions: false` |
| MongoDB | When the server is a replica set and the connection string names it (`?replicaSet=rs0`). Without `replicaSet` in the URL the adapter runs without transactions and reports nothing |
| SQLite | Only when the adapter was given `transactionOptions` |
| Other adapters | Unknown to this library. An adapter without a `sessions` registry is taken at its word: a string or number id counts as open |

## Does the database have transactions?

```ts
supportsTransactions(payload): Promise<boolean>
warnIfNoTransactions(payload, { plugin }): Promise<boolean>
```

A plugin that writes several documents in one operation relies on a transaction to store all of them or none. Payload's adapters run without one silently (see the table above), and a failure halfway then leaves the earlier writes in place. `warnIfNoTransactions` tells the host at startup:

```ts
import { warnIfNoTransactions } from '@xtr-dev/payload-tx'

export const billingPlugin = (): Plugin => (config) => ({
  ...config,
  onInit: async (payload) => {
    await config.onInit?.(payload)
    await warnIfNoTransactions(payload, { plugin: '@xtr-dev/payload-billing' })
  },
})
```

Both functions resolve with whether the database has transactions. `supportsTransactions` logs nothing. It asks the adapter to open a transaction and rolls it back at once when one was opened, so nothing is written and nothing stays open. The answer is found once per Payload instance and remembered. Call either function when the database is connected, which it is in `onInit`.

`warnIfNoTransactions` logs with `payload.logger.warn` when there are none:

| Database | Warning |
|---|---|
| MongoDB whose connection URL names no replica set | MongoDB is running without transactions, so writes spanning several documents are not atomic. Running MongoDB as a replica set (a single node is enough) with `replicaSet` in the connection URL enables transactions. |
| SQLite | Writes spanning several documents are not atomic on this database (SQLite). |
| Anything else, including Postgres or MongoDB with `transactionOptions: false` | The database adapter "postgres" is running without transactions, so writes spanning several documents are not atomic on this database. |

Every warning ends with the plugins it is about and how to turn it off: `Reported for: @xtr-dev/payload-billing. Set PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true to silence this warning.`

- A Payload instance is warned about once per process, however many plugins call and however many copies of the library they bring. The warning names the plugins that had called by then: the first, and any other that called while the database was still being checked.
- A host that runs without transactions on purpose sets the environment variable `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING` to `true` or `1`. The functions still return `false`.
- When the check itself fails because the database cannot open a transaction for another reason, both functions reject with the adapter's error and log no warning. The next call checks again.

The SQLite warning does not suggest `transactionOptions`, although that option turns transactions on. [Payload's documentation](https://payloadcms.com/docs/database/transactions) advises against it because it "can cause database locking issues", and in our own tests concurrent writes failed and writes were lost with it on.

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
    req,
    `UPDATE ${table} SET "stock" = "stock" - ${sqlLiteral(payload, units)} WHERE "id" = ${sqlIdLiteral(payload, id)} AND "stock" >= ${sqlLiteral(payload, units)} RETURNING "id"`,
  )
}
```

- `resolveSqlTable(payload, defaultTableName, columns?)` returns the quoted table name, with the Postgres schema when the adapter uses one, or `undefined` when the adapter is not a Drizzle adapter or the table or a column is missing. A collection with a custom `dbName` is found under its default name. Localized fields and fields with `hasMany` are stored in other tables, so asking for their column returns `undefined`.
- `executeSqlUpdate(payload, req, sql)` runs one `UPDATE … RETURNING` statement in the request's transaction, or on its own when `req` is `undefined` or has no open transaction, and returns whether a row changed. It throws on MongoDB.
- `sqlLiteral(payload, value)` and `sqlIdLiteral(payload, id)` write a value or a document id as a literal for the database of `payload`. The adapter's `execute` takes SQL text without parameters, so these are the only way a value should get into a statement. `sqlIdentifier(name)` quotes a table or column name.

What the literal helpers guard against:

- Text is quoted with its single quotes doubled. On Postgres, text with a backslash is written as an escape string (`E'…'` with the backslashes doubled). Postgres reads that the same whether `standard_conforming_strings` is on or off; with the setting off, an ordinary literal ending in `\'` would not end, and the rest of the text would be read as SQL. A literal is therefore only valid for the database of the `payload` it was made with.
- A negative number is written in parentheses (`(-1)`). Directly after a minus sign, `-1` would form `--`, which starts a comment that hides the rest of the statement, its `WHERE` clause included.
- `sqlIdLiteral` accepts any text, so ids such as `user@example.com` work. The literal has the type of the value you pass, and Postgres refuses to compare a column with a literal of another type (an integer column with `'abc'`), so pass the id in the type the collection uses.

When the database refuses a statement, `executeSqlUpdate` throws an error whose message is the database's reason and whose `cause` is the database's own error (on Postgres, `error.cause.code` is the SQLSTATE, such as `40001` for a serialization failure). The statement and its values are not in the message.

A failed statement does not cost you the transaction. On Postgres a failed statement leaves its transaction unable to do anything but roll back, and Postgres answers the later `COMMIT` with a rollback and no error, so `payload.create` would resolve with a document that was never stored. `executeSqlUpdate` therefore runs a statement that joins a Postgres transaction inside a savepoint (two extra round trips) and rolls back to it on failure. Statements sent through `executeSqlUpdate` on one transaction are run one after another. The savepoint does not protect statements you send some other way, so do not run those on the same transaction at the same time. SQLite undoes only the failed statement by itself.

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
- Values are `string`, `number`, `boolean`, `Date` (or a date string, for a date field) and `null`. In `onlyIf`, `null` matches an empty field, which on MongoDB includes a field that was never stored. A date matches the stored moment, however it was written when it was stored (SQLite keeps the text it was given, such as `2026-01-02` or a time with a `+01:00` offset). A `select` or `radio` field only takes one of its options.
- `id` may be a number or text, whichever the collection uses: `'42'` finds the document with id `42`. Text ids can hold any characters.
- Fields must be top-level `checkbox`, `date`, `number`, `text`, `textarea`, `email`, `code`, `select` or `radio` fields, not localized and without `hasMany`. Anything else throws before the database is touched, because it is stored in another table or in a shape that differs per adapter.

What it does not do: it runs no hooks, access control or validation and creates no version. `updatedAt` is set to the current time unless `set` gives it a value.

| Adapter | How | With `req` in a transaction |
|---|---|---|
| Postgres | One `UPDATE … WHERE id = … AND <conditions> RETURNING id` through the adapter's `execute` | Joins it. A second transaction claiming the same document waits for the first to end, then gets `false` if the first committed |
| SQLite | The same statement | Joins it. SQLite has one writing transaction per database at a time |
| MongoDB | `payload.db.updateOne` with the conditions in `where`, which the adapter runs as one `findOneAndUpdate` | Joins it. A second transaction claiming the same document is refused by MongoDB with a write conflict, which `claimUpdate` throws |
| Other | Throws `AtomicUpdateUnavailableError` before writing | |

What goes wrong is the same on every adapter:

| Input | Result |
|---|---|
| An unknown, localized or nested field, a value of the wrong type, a value outside a select's options, an `id` that is not a number or string | Throws before the database is touched |
| An `id` no document of the collection can have (`'abc'` where ids are numbers, UUIDs or ObjectIds) | `false` |
| The database itself fails (lock timeout, serialization failure, write conflict, lost connection) | Throws. On Postgres and SQLite the error has the database's reason as message and its error as `cause`, and the transaction of `req` stays usable (see [SQL building blocks](#sql-building-blocks)). A MongoDB transaction is aborted by the server and can only be rolled back |

`AtomicUpdateUnavailableError` is also thrown on a Drizzle adapter when the collection's table or a field's column cannot be found. Catch it if a weaker fallback (read, then write) is acceptable for your case. `claimUpdate` has no silent fallback, because with one two callers can both be told they won.

### Why not Payload's own conditional update?

`payload.db.updateOne({ where })` is atomic on MongoDB on every supported version, and `claimUpdate` uses it there. On the Drizzle adapters it selects the matching row and updates it in a second statement. `@payloadcms/drizzle` 3.90.0 added `options: { atomic: true }`, which does the update in one statement, but 3.89.0 and earlier ignore the option and fall back to the two statements without an error. A library that supports Payload from 3.37.0 cannot tell the two apart at run time, so `claimUpdate` sends its own statement on Postgres and SQLite.

## Running work after the commit

A hook runs inside the transaction of the operation that fired it. Work with an effect outside the database (an email, a webhook, a queued job) should wait until the data is committed, and anything that opens its own transaction cannot see the uncommitted rows at all.

```ts
runAfterCommit(payload, transactionID, run, onDropped?): void
deferUntilCommitted(payload, req, work): Promise<Deferral<T>>
withoutTransaction(req): PayloadRequest

type Deferral<T> =
  | { status: 'deferred'; completion: Promise<T | null> }
  | { status: 'no-transaction' }
  | { status: 'transaction-ended' }
```

`runAfterCommit` registers `run` for a transaction id from `getTransactionID`:

- After the commit, the callbacks of that transaction run one after another in the order they were registered, and `commitTransaction` resolves when they are done. An operation therefore still returns after its deferred work, as it would without a transaction.
- On a rollback, or a commit that throws, `run` is never called and `onDropped` is called instead.
- A callback that throws is logged with `payload.logger.error`. The commit has already happened, so the error does not reach the operation.

The transaction must be open when the work is registered. Take the id from `getTransactionID` and register without awaiting anything in between.

| Registered | What happens |
|---|---|
| While the transaction is open | Runs after the commit, or `onDropped` is called |
| After the transaction was committed or rolled back, or for an id that is no transaction (including any id on a database without transactions) | Throws `TransactionNotOpenError`. Nothing is registered: there is no commit left to wait for, and whether the changes were stored can no longer be told |
| From inside a `run` callback of the same transaction | Runs after the callbacks registered before it, before `commitTransaction` returns |
| From inside an `onDropped` handler of the same transaction | Its `onDropped` is called at once; `run` never runs |

An adapter without a `sessions` registry cannot be asked whether a transaction is open, so there the first row applies to every id.

`deferUntilCommitted` wraps that for callers who need the result, and never throws `TransactionNotOpenError`. Its `status` says what it did:

- `'deferred'`: `work` will receive `withoutTransaction(req)` after the commit. `completion` resolves to its result, resolves to `null` after a rollback or failed commit (`work` never ran), or rejects with the error `work` threw.
- `'no-transaction'`: `req` is missing or was never in a transaction. `work` was not called; run it yourself, as in the [example](#example).
- `'transaction-ended'`: `req` still carries the id of a transaction that has ended, committed or rolled back. `work` was not called. Do not run it on the assumption that the request's changes are stored; this usually means the request was kept past its operation.

Run the work yourself only for `'no-transaction'`. Treating everything that is not `'deferred'` alike would run the work right after a rollback.

`withoutTransaction(req)` returns a view of the request with its own `transactionID` slot (empty) and its own data loader. Operations given the view open and commit their own transactions. Everything else (user, locale, context) is shared with the original request. Use it for work that runs after the request's transaction ended, or for pieces of work that run at the same time: MongoDB rejects concurrent commands on one transaction. On SQLite with transactions, do not write through the view while the request's transaction is still open, because the database allows one writer and the write waits for the transaction that is waiting for your hook.

### When a commit is not a commit

Payload has no after-commit event, so the first `runAfterCommit` for a Payload instance replaces `payload.db.commitTransaction` and `payload.db.rollbackTransaction` with wrappers. A `commitTransaction` that resolves does not always mean the data is stored, so the wrapper runs the callbacks only when all of this holds, and calls `onDropped` otherwise:

- The adapter still held the transaction when it was asked to commit. Payload's adapters return quietly for a transaction that is gone, which is the case after a nested operation on the same request failed: Payload rolls the whole transaction back even when the caller caught the error.
- On MongoDB, the server had not aborted the transaction.
- On Postgres and SQLite, the transaction could still run a statement right before the commit (one `SELECT 1`, sent only when work is waiting). It cannot after a statement in it failed and the failure was caught: Postgres answers the `COMMIT` with a rollback and no error. It also cannot when its connection is lost. The reason is logged with `payload.logger.error`, because the adapter reports nothing. The operation itself still resolves; that is Payload's behaviour and the library does not change it.

One case is left on Payload before 3.95.0 with Postgres or SQLite: when the `COMMIT` statement itself fails (a serialization failure at commit under `SERIALIZABLE`, a connection lost at that very moment), the adapter swallows the error, `commitTransaction` resolves, and the callbacks run although nothing was stored. Payload 3.95.0 passes the error on ([payloadcms/payload#19159](https://github.com/payloadcms/payload/pull/19159)); the commit then throws and the callbacks are dropped. MongoDB reports a failed commit on every supported version.

A transaction that disappears from the adapter's registry without passing through the wrappers, because host code called a saved reference to the original method or ended it on the database client, is found by a check that runs every 2 seconds while callbacks are pending. Whether it was committed can no longer be told. The callbacks are run, with a warning in the log, because lost follow-up work is harder to notice than work that fails on a missing document.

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
| `payload.db.execute({ db, drizzle, raw })` returning `{ rows }`, and `drizzle`, `tableNameMap`, `tables`, `schemaName` on Drizzle adapters | `resolveSqlTable`, `executeSqlUpdate`, `claimUpdate`, the check before a commit | `tests/sql.spec.ts`, `tests/claimUpdate.spec.ts` |
| `payload.db.name` being `postgres` or `sqlite` on the Drizzle adapters and `mongoose` on the MongoDB adapter | `sqlLiteral`, `sqlIdLiteral`, the savepoint in `executeSqlUpdate`, date conditions in `claimUpdate` | `tests/sql.spec.ts`, "on a Postgres connection with standard_conforming_strings off" and "leaves the transaction usable when a statement in it fails…" |
| The error of a failed statement carrying the database's own error in `cause` (current Payload) or being that error (older Payload) | `executeSqlUpdate`, `claimUpdate` | `tests/sql.spec.ts`, "reports why the database refused a statement, without repeating the statement" |
| `payload.collections[slug].customIDType`, `payload.db.defaultIDType`, and `columnType` being `PgUUID` on the id column of a Postgres database with `idType: 'uuid'` | `claimUpdate` | `tests/claimUpdate.spec.ts`, "takes an id as number or text…" and "claimUpdate on a Postgres database with UUID ids" |
| A date field being a text column on SQLite, holding text SQLite's `strftime` can read | `claimUpdate` | `tests/claimUpdate.spec.ts`, "matches a date that was stored as …" |
| `payload.db.updateOne({ where })` being one `findOneAndUpdate` on MongoDB and returning `null` when nothing matched | `claimUpdate` | `tests/claimUpdate.spec.ts`, "lets exactly one of several simultaneous callers win" |
| Payload calling `payload.db.commitTransaction` / `rollbackTransaction` as properties of the adapter when it ends a transaction, not through a reference taken earlier | `runAfterCommit`, `deferUntilCommitted` | `tests/afterCommit.spec.ts`, "runs the work once the operation that registered it has committed, before that operation returns" |
| `commitTransaction` throwing when the commit fails (MongoDB; Postgres and SQLite from Payload 3.95.0), and returning quietly for a transaction the adapter no longer holds | `runAfterCommit`, `deferUntilCommitted` | `tests/afterCommit.spec.ts`, the tests under "a transaction that does not commit" |
| `payload.db.connection.getClient().options.replicaSet` holding the replica set's name on the MongoDB adapter | The wording of `warnIfNoTransactions` | `tests/standalone.spec.ts`, "warns once that MongoDB needs a replica set for transactions", and `tests/supportsTransactions.spec.ts`, "warns once, however often…" on MongoDB |
| `getDataLoader` and `isolateObjectProperty` exported from `payload`, and the data loader writing a read's transaction onto its own request | `withoutTransaction` | `tests/afterCommit.spec.ts`, "populates relationships with a data loader of its own" |

## Not included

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

Two more setups that CI runs:

```bash
# tests/standalone.spec.ts runs when this names a MongoDB server that is not a replica
# set, and is skipped otherwise. It can be combined with any DATABASE_ADAPTER.
docker run -d --name tx-mongo-standalone -p 127.0.0.1:57018:27017 mongo:7
STANDALONE_MONGODB_URI='mongodb://127.0.0.1:57018/' pnpm test

# The whole Postgres run on a server where backslashes in string literals are escapes.
# One group of tests in tests/sql.spec.ts turns the setting off for its own connections
# on any server.
docker exec tx-postgres psql -U postgres -c 'ALTER SYSTEM SET standard_conforming_strings = off' -c 'SELECT pg_reload_conf()'
```

Releases are cut with the manual "Release" workflow, which derives the version and `CHANGELOG.md` from the conventional-commit titles of merged pull requests.

## License

MIT
