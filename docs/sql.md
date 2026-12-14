# Running your own SQL in a Payload transaction

These functions are exported from `@xtr-dev/payload-tx`. The [README](https://github.com/xtr-dev/payload-tx#api-overview) lists their signatures and what they throw. The examples continue the README's: a plugin with a `reports` collection, in which each document is a report waiting to be built.

`claimUpdate` covers equality conditions. For a conditional statement it cannot express, such as counting down, send your own statement and make it join the request's transaction.

## SQL helpers

These work on Postgres and SQLite. On MongoDB `resolveSqlTable` returns `undefined` and the others throw.

**Every value in the statement must go through `sqlLiteral` or `sqlIdLiteral`.** The adapter's `execute` takes SQL text without parameters, so a value you interpolate directly is an SQL injection. The two functions escape a value for the database of the `payload` they are given. [INTERNALS.md](https://github.com/xtr-dev/payload-tx/blob/main/INTERNALS.md#how-the-sql-helpers-keep-a-statement-safe) describes the escaping rules and names the tests for them.

This example gives `reports` a number field `retriesLeft` and takes one retry if any is left. `payload`, `req` and the report's `id` come from the surrounding code, such as a hook:

```ts
import {
  executeSqlUpdate,
  resolveSqlTable,
  sqlIdentifier,
  sqlIdLiteral,
  sqlLiteral,
  toSnakeCase,
} from '@xtr-dev/payload-tx'

const column = toSnakeCase('retriesLeft') // 'retries_left'
const table = resolveSqlTable(payload, toSnakeCase('reports'), ['id', column])
if (!table) {
  // MongoDB, or the table or column is not there. There is no atomic statement to send.
  throw new Error('Cannot take a retry atomically on this database')
}

const retriesLeft = sqlIdentifier(column)
const taken = await executeSqlUpdate(
  payload,
  req,
  `UPDATE ${table} SET ${retriesLeft} = ${retriesLeft} - 1
   WHERE "id" = ${sqlIdLiteral(payload, id)} AND ${retriesLeft} >= ${sqlLiteral(payload, 1)}
   RETURNING "id"`,
)
```

`taken` is `true` when a row was changed and `false` when no retry was left.

| Function | Details |
|---|---|
| `toSnakeCase(value)` | `workflow-runs` and `workflowRuns` both become `workflow_runs`, the name Payload's Postgres and SQLite adapters derive. |
| `executeSqlUpdate(payload, req, sql)` | Runs one statement in the transaction of `req`, or on its own when `req` has no open transaction. Returns `true` when the statement returned at least one row, so the statement must end in a `RETURNING` clause: without one the result is always `false`. It runs whatever statement it is given, but only `UPDATE … RETURNING` is covered by the tests. |
| `sqlLiteral(payload, value)` | Writes a value as a literal for the database of `payload`: `null` as `NULL` (compare with `IS NULL`), booleans as `TRUE` and `FALSE`, a finite number, a `Date` as its ISO 8601 text, text as a quoted string. On SQLite a date column holds the text it was given, so a comparison with a `Date` literal only matches values stored in that same ISO form. |
| `sqlIdLiteral(payload, id)` | Writes a document id as a literal. It does not convert the id. The literal has the type of the value you pass, and Postgres refuses to compare a column with a literal of another type (an integer column with `'abc'`), so pass the id in the type the collection uses. Text ids can hold any characters, such as `user@example.com`. |
| `sqlIdentifier(name)` | Puts a table or column name in double quotes, with any double quote in the name doubled. |

`resolveSqlTable` returns the quoted table name, with the Postgres schema when the adapter uses one, or `undefined` when the table or one of the columns is missing. Pass it the table name Payload derives by default (`toSnakeCase(slug)`), also for a collection with a custom `dbName`: the function returns the custom name.

`columns` are column names, not field names. Localized fields and fields with `hasMany` are stored in other tables, so their columns are missing. When the function returns `undefined`, decide in your plugin whether to fail or to use a weaker fallback.

When the database refuses a statement, `executeSqlUpdate` throws an error whose message is `The database refused the statement:` followed by the database's reason, and whose `cause` is the database's own error. The statement and its values are not in the message. The request's transaction stays usable.

On Postgres, a failed statement leaves a transaction able only to roll back. To keep the transaction usable, `executeSqlUpdate` runs the statement inside a savepoint (a point in the transaction that can be rolled back to) and rolls back to it. The savepoint does not cover statements you send another way, so do not run those on the same transaction at the same time.

## The transaction handle

`getTransactionSession<TSession>(payload, req)` returns the handle of the request's open transaction: the Drizzle transaction on Postgres and SQLite, and the `ClientSession` (a type of the `mongodb` driver package) on MongoDB, which you pass as `{ session }` to a Mongoose model. It returns `undefined` when the request has no open transaction or the adapter keeps no registry of its transactions.

Prefer `executeSqlUpdate` for SQL. Use the handle for what it cannot do, such as the retry example on MongoDB, with an operator like `$inc`:

```ts
import type { MongooseAdapter } from '@payloadcms/db-mongodb'
import type { ClientSession } from 'mongodb'

// `undefined` without an open transaction. The update then runs and commits on its own.
const session = await getTransactionSession<ClientSession>(payload, req)
// Payload types `payload.db` as the adapter-independent interface, hence the cast.
// `id` is the id as Payload returns it. Mongoose converts the text to an ObjectId.
const result = await (payload.db as unknown as MongooseAdapter).collections.reports.updateOne(
  { _id: id, retriesLeft: { $gte: 1 } },
  { $inc: { retriesLeft: -1 } },
  { session },
)
const taken = result.modifiedCount === 1
```

A statement you send on a Postgres transaction yourself has no savepoint around it, so a failure leaves the transaction able only to roll back.
