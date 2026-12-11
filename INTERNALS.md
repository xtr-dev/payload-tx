# What payload-tx depends on inside Payload

Payload has no public API for telling whether a request is in an open transaction, for joining that transaction with a statement of your own, or for running code after a commit. `@xtr-dev/payload-tx` reads the parts of Payload and its database adapters listed below. None of them is public API. Each has a test that fails when it changes, and CI runs those tests on the oldest and the newest supported Payload.

The `sessions` registry is the object in which an adapter keeps its open transactions by id.

| Internal | Used by | Test that pins it |
|---|---|---|
| `payload.db.sessions`: open transactions by id. An object with the Drizzle transaction in `db` (Drizzle adapters) or the `ClientSession` with `inTransaction()` (MongoDB) | `getTransactionID`, `hasActiveTransaction`, `getTransactionSession`, the after-commit safeguards, `expectTransactions` | `tests/transaction.spec.ts`, "finds open transactions in the registry the adapter keeps" and "reports a transaction from when it is opened until it ends" |
| `req.transactionID` holding a promise of `null` or `{}` when there is no transaction | `getTransactionID` | `tests/transaction.spec.ts`, "is not misled by what the data loader leaves…" |
| `payload.db.execute({ db, drizzle, raw })` returning `{ rows }`, and `drizzle`, `tableNameMap`, `tables`, `schemaName` on Drizzle adapters | `resolveSqlTable`, `executeSqlUpdate`, `claimUpdate`, the `SELECT 1` sent before a commit | `tests/sql.spec.ts`, `tests/claimUpdate.spec.ts` |
| `payload.db.name` being `postgres` or `sqlite` on the Drizzle adapters and `mongoose` on the MongoDB adapter | `sqlLiteral`, `sqlIdLiteral`, the savepoint in `executeSqlUpdate`, date conditions in `claimUpdate` | `tests/sql.spec.ts`, "on a Postgres connection with standard_conforming_strings off" and "leaves the transaction usable when a statement in it fails…" |
| The error of a failed statement carrying the database's own error in `cause` (current Payload) or being that error (older Payload) | `executeSqlUpdate`, `claimUpdate` | `tests/sql.spec.ts`, "reports why the database refused a statement, without repeating the statement" |
| `payload.collections[slug].customIDType`, `payload.db.defaultIDType`, and `columnType` being `PgUUID` on the id column of a Postgres database with `idType: 'uuid'` | `claimUpdate` | `tests/claimUpdate.spec.ts`, "takes an id as number or text…" and "claimUpdate on a Postgres database with UUID ids" |
| A date field being a text column on SQLite, holding text SQLite's `strftime` can read | `claimUpdate` | `tests/claimUpdate.spec.ts`, "matches a date that was stored as …" |
| `payload.db.updateOne({ where })` being one `findOneAndUpdate` on MongoDB and returning `null` when nothing matched | `claimUpdate` | `tests/claimUpdate.spec.ts`, "lets exactly one of several simultaneous callers win" |
| Payload calling `payload.db.commitTransaction` / `rollbackTransaction` as properties of the adapter when it ends a transaction, not through a reference taken earlier | `runAfterCommit`, `deferUntilCommitted` | `tests/afterCommit.spec.ts`, "runs the work once the operation that registered it has committed, before that operation returns" |
| `commitTransaction` throwing when the commit fails (MongoDB; Postgres and SQLite from Payload 3.95.0), and returning quietly for a transaction the adapter no longer holds | `runAfterCommit`, `deferUntilCommitted` | `tests/afterCommit.spec.ts`, the tests under "a transaction that does not commit" |
| `payload.db.connection.getClient().options.replicaSet` holding the replica set's name on the MongoDB adapter | The wording of `warnIfNoTransactions` | `tests/standalone.spec.ts`, "warns once that MongoDB needs a replica set for transactions", and `tests/supportsTransactions.spec.ts`, "warns once, however often…" on MongoDB |
| `getDataLoader` and `isolateObjectProperty` exported from `payload`, and the data loader writing a read's transaction onto its own request | `withoutTransaction` | `tests/afterCommit.spec.ts`, "populates relationships with a data loader of its own" |

## Database adapters that are not Payload's own

`claimUpdate` throws `AtomicUpdateUnavailableError` and the SQL helpers do not work. If the adapter also keeps no `sessions` registry, the library cannot ask whether a transaction is open: a string or number in `req.transactionID` counts as open, and `runAfterCommit` accepts any id. Work registered there for an id that is never committed through the adapter is never called, and nothing is logged.

## How the MongoDB adapter decides about transactions

Payload's MongoDB adapter decides after it has connected: it keeps transactions only when the MongoDB driver's client options hold a replica set name, and turns them off otherwise without logging anything. The name comes from `?replicaSet=rs0` in the connection string. For a `mongodb+srv://` string without that parameter, the driver takes it from the `replicaSet` entry of the host's DNS TXT record, which Atlas publishes for replica set clusters. A host whose TXT record has no such entry runs without transactions. The SRV case was read from the adapter and driver source (driver 6.20) and not run against Atlas, so check your own setup with `supportsTransactions(payload)` or the startup warning.

## Why `claimUpdate` does not use Payload's conditional update

`claimUpdate` never passes `options: { atomic: true }` to Payload, on any Payload version. `payload.db.updateOne({ where })` is atomic on MongoDB on every supported Payload version, and `claimUpdate` uses it there. On the Postgres and SQLite adapters, which are built on Drizzle, it selects the matching row and updates it in a second statement. `@payloadcms/drizzle` 3.90.0 added `options: { atomic: true }`, which does the update in one statement, but 3.89.0 and earlier ignore the option and run the two statements without an error. A caller on the supported range of Payload versions could not tell which of the two it got, so `claimUpdate` sends its own `UPDATE … WHERE … RETURNING` statement on Postgres and SQLite and has no check of the Payload version.

## When a resolved commit is not a commit

A `commitTransaction` that resolves does not always mean the data is stored. The wrapper around it runs the after-commit callbacks only when all of the following hold, and calls `onDropped` otherwise:

- The adapter still held the transaction when it was asked to commit. Payload's adapters return without an error for a transaction that is gone. That happens after a nested operation on the same request failed: Payload rolls the whole transaction back, even when the caller caught the error.
- On MongoDB, the session still reported an open transaction, and the commit did not throw. A transaction that the server aborted after a write conflict fails at its commit.
- On Postgres and SQLite, the transaction could still run a statement right before the commit. The wrapper sends one `SELECT 1` to find out, and only when work is waiting. A Postgres transaction cannot run a statement after one of its statements failed, even if the failure was caught, and Postgres then answers `COMMIT` with a rollback and no error. A transaction whose connection is lost cannot run a statement either. The library logs the reason with `payload.logger.error`, because the adapter reports nothing. The operation itself still resolves, as it does without this library.

That leaves two cases in which callbacks run although the data may not be stored:

1. **Payload before 3.95.0 on Postgres or SQLite, when the `COMMIT` statement itself fails**, for example with a serialization failure under `SERIALIZABLE` or a connection lost at that moment. The adapter swallows the error, `commitTransaction` resolves, and the callbacks run. Payload 3.95.0 passes the error on ([payloadcms/payload#19159](https://github.com/payloadcms/payload/pull/19159)), so the commit throws and the callbacks are dropped. MongoDB reports a failed commit on every supported version.
2. **A transaction that ends without the wrappers seeing it**, because host code called a saved reference to the adapter's original method or ended the transaction on the database client. While callbacks are pending, the library checks every 2 seconds whether their transactions are still in the adapter's registry. For one that is gone, it can no longer tell whether it was committed. It runs the callbacks and logs a warning, because follow-up work that never runs and leaves no trace is harder to notice than work that fails on a missing document. The timer of this check does not keep the process alive. An adapter without a `sessions` registry gets no such check.

Case 2 differs from the `'transaction-ended'` status of `deferUntilCommitted`, where nothing runs. There the work was never registered, and the caller is told. Here the work was accepted while the transaction was open, and no caller is waiting for an answer.

## State shared between copies of the library

A bundler can evaluate the package more than once in a process, and two plugins can each bring a copy. State that one copy writes and another reads (pending after-commit work, the answer of `supportsTransactions`, the startup warning, the order of statements on a transaction) is kept on `globalThis` under the key `Symbol.for('@xtr-dev/payload-tx.sharedState.v1')`, in `WeakMap`s keyed by Payload instance. An adapter whose `commitTransaction` and `rollbackTransaction` are wrapped is marked with `Symbol.for('@xtr-dev/payload-tx.afterCommit.v1')`, so a second copy does not wrap it again.

Both keys carry the same version suffix. It changes when the layout of the stored values changes incompatibly. Copies with different suffixes keep separate state and each wrap the adapter. See `src/sharedState.ts`.

The error classes are not shared. Each copy has its own `AtomicUpdateUnavailableError` and `TransactionNotOpenError`, so `instanceof` is `false` for an error that another copy threw. Code that receives errors from another copy's call compares `error.name`.

## Registering after-commit work from inside a callback

`runAfterCommit` called from inside a `run` callback, for the transaction that callback belongs to, registers work that runs after the callbacks registered before it and before `commitTransaction` returns. Called from inside an `onDropped` handler of the same transaction, its `onDropped` is called at once and its `run` is not called.

## How the SQL helpers keep a statement safe

The adapter's `execute` takes SQL text without parameters, so `sqlLiteral` and `sqlIdLiteral` write every value into the text. The tests for what follows are in [`tests/sql.spec.ts`](https://github.com/xtr-dev/payload-tx/blob/main/tests/sql.spec.ts).

- Text is quoted with its single quotes doubled. On Postgres, text with a backslash is written as an escape string (`E'…'` with the backslashes doubled), which Postgres reads the same whether its setting `standard_conforming_strings` is on or off. With the setting off, a backslash before the closing quote of an ordinary literal would keep the literal open, and the text after it would be read as SQL. Because of this difference, a literal is only valid for the database of the `payload` it was made with.
- A negative number is written in parentheses, as `(-1)`. Placed directly after a minus sign, `-1` would form `--`, which starts a comment that hides the rest of the statement, its `WHERE` clause included.
- Text and identifiers with a NUL character are refused.

A failed statement normally leaves a Postgres transaction able only to roll back, and Postgres answers the later `COMMIT` with a rollback and no error, so `payload.create` would resolve with a document that was never stored. `executeSqlUpdate` therefore wraps a statement that joins a Postgres transaction in a savepoint (a point inside the transaction that can be rolled back to, at the cost of two extra round trips) and rolls back to it on failure. SQLite undoes a failed statement by itself and leaves the transaction as it was.

Statements sent through `executeSqlUpdate` on one transaction run one after another, because they share the savepoint's name. The savepoint does not cover statements sent another way.
