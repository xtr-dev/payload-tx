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

## State shared between copies of the library

A bundler can evaluate the package more than once in a process, and two plugins can each bring a copy. State that one copy writes and another reads (pending after-commit work, the answer of `supportsTransactions`, the startup warning, the order of statements on a transaction) is kept on `globalThis` under the key `Symbol.for('@xtr-dev/payload-tx.sharedState.v1')`, in `WeakMap`s keyed by Payload instance. An adapter whose `commitTransaction` and `rollbackTransaction` are wrapped is marked with `Symbol.for('@xtr-dev/payload-tx.afterCommit.v1')`, so a second copy does not wrap it again.

Both keys carry the same version suffix. It changes when the layout of the stored values changes incompatibly. Copies with different suffixes keep separate state and each wrap the adapter. See `src/sharedState.ts`.
