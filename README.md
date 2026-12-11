# @xtr-dev/payload-tx

Database transaction helpers for authors of Payload CMS 3 plugins. One API covers Postgres, SQLite and MongoDB. Where the databases behave differently, each helper's section says how.

A plugin's hook usually needs two things that Payload has no public API for:

- **Claim a document.** `claimUpdate` changes a document only if it still has the values you expect, in one atomic statement, and returns whether it did. Of several requests that try to move the same export from `pending` to `running`, one gets `true`.
- **Run work after the commit.** A hook runs inside the transaction of the operation that fired it. `deferUntilCommitted` holds work back until that transaction has committed, and drops it when the transaction is rolled back. Two cases in which work can still run for data that was not stored are listed under [When deferred work is dropped, or runs without a commit](#when-deferred-work-is-dropped-or-runs-without-a-commit).

```ts
import { claimUpdate, deferUntilCommitted } from '@xtr-dev/payload-tx'

const claimed = await claimUpdate(req.payload, {
  collection: 'exports',
  id: doc.id,
  onlyIf: { status: 'pending' },
  set: { status: 'running' },
  req,
})

const deferral = await deferUntilCommitted(req.payload, req, (workReq) => notify(doc.id, workReq))
```

Around these two it has helpers that tell whether a request is in an open transaction, that warn the host application (the Payload app your plugin is installed in) at startup when its database has no transactions, and that run a conditional SQL statement of your own inside the request's transaction. `@xtr-dev/payload-tx/testing` is a Vitest setup for running a plugin's tests on all three databases.

What to know before adopting it:

- **It replaces two methods of the database adapter.** Payload has no after-commit event, so the first after-commit registration for a Payload instance replaces `payload.db.commitTransaction` and `payload.db.rollbackTransaction` with wrappers that call the originals. Nothing is replaced until then.
- **It reads adapter internals.** `req.transactionID` alone does not say whether a request is in a transaction: it can hold a promise, an empty object or the id of a transaction that has ended. The helpers ask the adapter's own registry of open transactions, which Payload does not document. [INTERNALS.md](https://github.com/xtr-dev/payload-tx/blob/main/INTERNALS.md) lists every internal the library reads and the test that fails when it changes.
- **Deferred work is held in memory and delays the operation.** The operation does not return until its deferred work has finished, and the work is lost when the process dies first. See [Deferred work delays the operation and is not durable](#deferred-work-delays-the-operation-and-is-not-durable).
- **`claimUpdate` writes straight to the database.** It runs no hooks, access control or validation.

It does not start or commit transactions for you (use `payload.db.beginTransaction` and `payload.db.commitTransaction`), it is not a job queue, and it does not undo work on a database without transactions.

Versions before 1.0 may contain breaking changes in a minor release. The [changelog](https://github.com/xtr-dev/payload-tx/blob/main/CHANGELOG.md) lists them.

## Contents

- [What you get per database](#what-you-get-per-database)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [API overview](#api-overview)
- [Claiming a document](#claiming-a-document)
- [Running work after the commit](#running-work-after-the-commit)
- [Detecting transactions](#detecting-transactions)
- [Running your own SQL in the transaction](#running-your-own-sql-in-the-transaction)
- [Testing against all three databases](#testing-against-all-three-databases)
- [Limits and caveats](#limits-and-caveats)
- [Troubleshooting](#troubleshooting)
- [Internals, contributing and license](#internals-contributing-and-license)

## What you get per database

Whether a hook runs in a transaction depends on the database and how the host configured it, and most of the library follows from that.

| Database | Operations run in a transaction | `claimUpdate` | `deferUntilCommitted` | SQL helpers | Startup warning |
|---|---|---|---|---|---|
| Postgres | Yes, unless the adapter was given `transactionOptions: false` | Atomic | `'deferred'`: work runs after the commit | Yes | None |
| MongoDB, replica set named in the connection string (`?replicaSet=rs0`) | Yes | Atomic | `'deferred'` | No | None |
| MongoDB without `replicaSet` in the connection string | No. The adapter turns transactions off and reports nothing | Atomic | `'no-transaction'`: you run the work yourself | No | Logged |
| SQLite | No, unless the adapter was given `transactionOptions` | Atomic | `'no-transaction'` | Yes | Logged |

On a database without transactions, `runAfterCommit` throws `TransactionNotOpenError`, because there is no commit to wait for. SQLite with `transactionOptions` behaves like the Postgres row, but [Payload's documentation](https://payloadcms.com/docs/database/transactions) advises against the option because it "can cause database locking issues".

The tests run on `@payloadcms/db-postgres` (Postgres 16), `@payloadcms/db-sqlite` and `@payloadcms/db-mongodb` (MongoDB 7, as a replica set and as a single server without one). Payload's other Drizzle adapters (Vercel Postgres, D1) are not covered by the tests. A third-party adapter gets `AtomicUpdateUnavailableError` from `claimUpdate`, and see [Limits and caveats](#limits-and-caveats) for after-commit work on one.

## Requirements

- `payload` `^3.37.0`, a peer dependency. CI runs the tests on 3.37.0 and on the version in [`pnpm-lock.yaml`](https://github.com/xtr-dev/payload-tx/blob/main/pnpm-lock.yaml). On Postgres and SQLite, after-commit work has one more failure case before Payload 3.95.0, described under [When deferred work is dropped, or runs without a commit](#when-deferred-work-is-dropped-or-runs-without-a-commit).
- Node.js `^18.20.2` or `>=20.9.0`. The package is ESM only.
- No database adapter is required by the main entry point. `@xtr-dev/payload-tx/testing` imports all three adapters, see [Testing against all three databases](#testing-against-all-three-databases).

```bash
pnpm add @xtr-dev/payload-tx
```

A plugin lists it under `dependencies`, so the host application does not install it. Two plugins that each bring a copy share one set of pending work, see [Limits and caveats](#limits-and-caveats).

There is nothing to register: no entry in `plugins`, no migration, no import map entry and no generated types. An application can call the helpers from its own hooks in the same way a plugin does.

## Quick start

This plugin adds an `exports` collection. When an export is created, its hook claims it and logs a line once the export is stored.

1. Install the package in your plugin:

   ```bash
   pnpm add @xtr-dev/payload-tx
   ```

2. Write the plugin:

   ```ts
   // exportsPlugin.ts
   import type { CollectionAfterChangeHook, PayloadRequest, Plugin } from 'payload'

   import { claimUpdate, deferUntilCommitted, warnIfNoTransactions } from '@xtr-dev/payload-tx'

   const startExport: CollectionAfterChangeHook = async ({ doc, req }) => {
     // Joins the hook's transaction because `req` is passed.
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

     // Keep this short: the operation does not return until it has finished.
     const start = async (workReq: PayloadRequest): Promise<void> => {
       workReq.payload.logger.info(`Export ${doc.id} is stored, starting it`)
     }

     const deferral = await deferUntilCommitted(req.payload, req, start)
     if (deferral.status === 'no-transaction') {
       // The database has no transactions, so the document is already stored.
       await start(req)
     }
     return doc
   }

   export const exportsPlugin = (): Plugin => (config) => ({
     ...config,
     collections: [
       ...(config.collections ?? []),
       {
         slug: 'exports',
         fields: [
           {
             name: 'status',
             type: 'select',
             defaultValue: 'pending',
             options: ['pending', 'running', 'done'],
           },
         ],
         hooks: { afterChange: [startExport] },
       },
     ],
     onInit: async (payload) => {
       await config.onInit?.(payload)
       await warnIfNoTransactions(payload, { plugin: 'my-exports-plugin' })
     },
   })
   ```

3. Add `exportsPlugin()` to the `plugins` of a Payload config and create an export, in the admin panel or with the Local API:

   ```ts
   const created = await payload.create({ collection: 'exports', data: {} })
   const stored = await payload.findByID({ collection: 'exports', id: created.id })
   console.log('returned:', created.status, 'stored:', stored.status)
   ```

4. Read the log (timestamps left out here). On Postgres:

   ```
   INFO: Export 1 is stored, starting it
   returned: pending stored: running
   ```

   On SQLite the startup warning comes first, because the database has no transactions:

   ```
   WARN: Writes spanning several documents are not atomic on this database (SQLite). Reported for: my-exports-plugin. Set PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true to silence this warning.
   INFO: Export 1 is stored, starting it
   returned: pending stored: running
   ```

The operation returns `pending` although `running` is stored: `claimUpdate` writes to the database and leaves the hook's `doc` as it was. Set `doc.status` yourself when the caller should see the new value.

The two paths treat a failure in `start` differently. Deferred work that throws is logged with `payload.logger.error` and the operation still succeeds, because its commit has happened. In the `'no-transaction'` branch the hook awaits `start` itself, so an error there fails the operation, after the document was stored.

## API overview

Everything is exported from `@xtr-dev/payload-tx`, the error classes and types included. Functions that take `payload` throw a `TypeError` when it is not a Payload instance (`resolveSqlTable` does not check). `req` may be a full `PayloadRequest`, a partial one such as `{ transactionID }`, `null` or `undefined`, except where the signature says otherwise.

| Function | Returns | Throws |
|---|---|---|
| [`claimUpdate(payload, { collection, id, set, onlyIf?, req? })`](#claiming-a-document) | `Promise<boolean>`: whether the document was changed | `Error` for input it cannot handle, `AtomicUpdateUnavailableError`, the database's error |
| [`deferUntilCommitted<T>(payload, req: PayloadRequest \| undefined, work: (req: PayloadRequest) => Promise<T>)`](#defer-work-from-a-hook) | `Promise<Deferral<T>>` | Nothing of its own |
| [`runAfterCommit(payload, transactionID, run: () => Promise<void>, onDropped?: () => void)`](#register-a-callback-for-a-transaction-id) | `void` | `TransactionNotOpenError` |
| [`withoutTransaction(req: PayloadRequest)`](#a-request-outside-the-transaction) | `PayloadRequest` | |
| [`getTransactionID(payload, req)`](#is-this-request-in-a-transaction) | `Promise<number \| string \| undefined>` | |
| [`hasActiveTransaction(payload, req)`](#is-this-request-in-a-transaction) | `Promise<boolean>` | |
| [`supportsTransactions(payload)`](#does-the-database-have-transactions) | `Promise<boolean>` | The adapter's error when the check fails |
| [`warnIfNoTransactions(payload, { plugin: string })`](#does-the-database-have-transactions) | `Promise<boolean>` | `TypeError` for an empty `plugin`, the adapter's error when the check fails |
| [`getTransactionSession<TSession = unknown>(payload, req)`](#the-transaction-handle) | `Promise<TSession \| undefined>`: the Drizzle transaction or MongoDB `ClientSession` | |
| [`executeSqlUpdate(payload, req, sql: string)`](#sql-helpers) | `Promise<boolean>`: whether the statement returned a row | `Error` on MongoDB and other adapters without SQL, `Error` with the database's error as `cause` |
| [`resolveSqlTable(payload, defaultTableName: string, columns?: string[])`](#sql-helpers) | `string \| undefined` | |
| [`sqlLiteral(payload, value: boolean \| Date \| null \| number \| string)`](#sql-helpers) | `string` | `Error` for a non-finite number, an invalid date, text with a NUL character, or an adapter without SQL |
| [`sqlIdLiteral(payload, id: number \| string)`](#sql-helpers) | `string` | As `sqlLiteral` |
| [`sqlIdentifier(name: string)`](#sql-helpers) | `string` | `Error` for a name with a NUL character |
| [`toSnakeCase(value: string)`](#sql-helpers) | `string` | |

Exported types: `ClaimUpdateArgs`, `ClaimValue`, `Deferral`, `SqlValue`, `TransactionCarrier`, `TransactionID`, `WarnIfNoTransactionsOptions`.

## Claiming a document

```ts
claimUpdate(payload: Payload, args: ClaimUpdateArgs): Promise<boolean>

interface ClaimUpdateArgs {
  collection: string
  id: number | string
  set: Record<string, ClaimValue>
  onlyIf?: Record<string, ClaimValue>
  req?: TransactionCarrier | null
}

type ClaimValue = boolean | Date | null | number | string
```

`claimUpdate` sets the fields in `set` if every field in `onlyIf` equals the given value, in one atomic statement. It returns `true` when it changed the document. It returns `false`, having written nothing, when a condition did not hold or the document does not exist. Without `onlyIf` the only condition is that the document exists.

When several callers send the same claim and `set` makes the condition false, one of them gets `true`. What the others get depends on the database, see [Concurrent claims](#concurrent-claims).

**Inside a hook, always pass `req`.** With `req`, the statement joins the request's open transaction. Without it, the statement runs on another connection and commits on its own. On Postgres and MongoDB it then waits for the lock that the hook's transaction holds on the document, while that transaction waits for the hook to return, so the operation hangs. On Postgres, a claim without `req` on a document that the transaction itself created returns `false`, because the row is not visible outside the transaction.

```ts
// Give a flag back once, however many cancellations arrive at the same time.
const released = await claimUpdate(payload, {
  collection: 'orders',
  id: orderId,
  onlyIf: { inventoryReduced: true },
  set: { inventoryReduced: false },
  req,
})

// Replace a value only if it is still the one that was read earlier.
const fired = await claimUpdate(payload, {
  collection: 'triggers',
  id: trigger.id,
  onlyIf: { lastFiredAt: trigger.lastFiredAt ?? null },
  set: { lastFiredAt: new Date() },
  req,
})
```

`claimUpdate` runs no hooks, no access control and no validation, and creates no version. Check that the user may change the document before you call it. `updatedAt` is set to the current time unless `set` gives it a value. Field names and values are not typed against your generated collection types.

### What it accepts

- Conditions are equalities. For a range condition such as "older than", read the value and claim with the value you read, as in the second example.
- Values are `string`, `number`, `boolean`, `Date` (or a date string, for a date field) and `null`. In `onlyIf`, `null` matches an empty field, which on MongoDB includes a field that was never stored. A date matches the stored moment, whatever notation it was stored in (SQLite keeps the text it was given, such as `2026-01-02` or a time with a `+01:00` offset). A `select` or `radio` field takes only its own options.
- Fields are top-level `checkbox`, `date`, `number`, `text`, `textarea`, `email`, `code`, `select` or `radio` fields that are not localized and do not have `hasMany`. Other fields are stored in another table or in a form that differs per adapter.
- `id` is a number or text and is converted to the type the collection uses: `'42'` finds the document with id `42`. Only `claimUpdate` converts ids. [`sqlIdLiteral`](#sql-helpers) does not.

### Results and errors

The same input gives the same result on every database:

| Input | Result |
|---|---|
| A condition does not hold, or no document has this id | `false` |
| An `id` no document of the collection can have (`'abc'` where ids are numbers, UUIDs or ObjectIds) | `false` |
| An unknown collection, an unknown, localized or nested field, a value of the wrong type, a value outside a select's options, an empty `set`, an `id` that is not a number or string | Throws an `Error` before the database is touched |
| An adapter other than Payload's Postgres, SQLite and MongoDB adapters, or a Drizzle adapter on which the collection's table or a field's column cannot be found | Throws `AtomicUpdateUnavailableError` before anything is written |
| The database fails (lock timeout, serialization failure, write conflict, lost connection) | Throws, see below |

When the database fails on Postgres or SQLite, the error's message is `The database refused the statement:` followed by the database's reason, and its `cause` is the database's own error (on Postgres, `error.cause.code` is the SQLSTATE error code, such as `55P03` for a lock timeout). The statement and its values are not in the message. The transaction of `req` stays usable. On MongoDB the driver's error is thrown as it is, and a transaction of `req` is aborted by the server and can only be rolled back.

Catch `AtomicUpdateUnavailableError` if a read followed by a write is acceptable for your case. `claimUpdate` does not fall back to that by itself, because two callers could then both be told they won.

### Concurrent claims

| Database | How the claim is sent | A second claim on the same document while the first is uncommitted |
|---|---|---|
| Postgres | One `UPDATE … WHERE id = … AND <conditions> RETURNING id` through the adapter's `execute` | Waits for the first transaction to end, then returns `false` if the first committed |
| SQLite | The same statement | SQLite has one writing transaction per database at a time |
| MongoDB | `payload.db.updateOne` with the conditions in `where`, which the adapter runs as one `findOneAndUpdate` | From inside another transaction: MongoDB refuses it with a write conflict, which `claimUpdate` throws, and that transaction is aborted |

Claims sent outside a transaction, on any of the three, return `true` to one caller and `false` to the others.

### Why not Payload's own conditional update?

`payload.db.updateOne({ where })` is atomic on MongoDB on every supported Payload version, and `claimUpdate` uses it there. On the Drizzle adapters it selects the matching row and updates it in a second statement. `@payloadcms/drizzle` 3.90.0 added `options: { atomic: true }`, which does the update in one statement, but 3.89.0 and earlier ignore the option and run the two statements without an error. A caller on the supported range of Payload versions would not notice which one it got, so `claimUpdate` sends its own statement on Postgres and SQLite.

## Running work after the commit

A hook runs inside the transaction of the operation that fired it. Work with an effect outside the database (an email, a webhook, a queued job) should wait until the data is committed, and work that opens its own transaction cannot see the uncommitted rows at all.

Use `deferUntilCommitted` in a hook. It takes the request, never throws `TransactionNotOpenError`, tells you which of three situations you are in, and gives the work a request that is outside the transaction. `runAfterCommit` is the lower-level function it is built on: it takes a transaction id and throws when that transaction is not open.

### Defer work from a hook

```ts
deferUntilCommitted<T>(
  payload: Payload,
  req: PayloadRequest | undefined,
  work: (req: PayloadRequest) => Promise<T>,
): Promise<Deferral<T>>

type Deferral<T> =
  | { status: 'deferred'; completion: Promise<T | null> }
  | { status: 'no-transaction' }
  | { status: 'transaction-ended' }
```

`status` says what happened:

- `'deferred'`: `req` is in an open transaction. After the commit, `work` is called with [`withoutTransaction(req)`](#a-request-outside-the-transaction).
- `'no-transaction'`: `req` is `undefined` or was never in a transaction, which is the case on a database without transactions. `work` was not called. The data is already stored, so call `work` yourself, as in the [quick start](#quick-start).
- `'transaction-ended'`: `req` carries the id of a transaction that has ended, and whether it was committed or rolled back is no longer known. `work` was not called. This usually means the request was kept past its operation. Do not run the work on the assumption that the request's changes are stored.

Run the work yourself only for `'no-transaction'`. Code that treats every status other than `'deferred'` alike runs the work right after a rollback.

`completion` settles when the transaction has ended:

- It resolves to what `work` returned.
- It resolves to `null` when the transaction was rolled back or its commit failed. `work` was not called.
- It rejects with the error `work` threw. The same error is logged with `payload.logger.error`, and it does not reach the operation, whose commit has happened.

You may ignore `completion`. The library attaches its own handler, so a rejection that nobody awaits is not an unhandled rejection.

**Do not await `completion` inside the hook.** It settles after the commit, and the commit happens after the hook returns, so the operation would never finish. Await it in code that runs after the commit, such as the code that owns the transaction:

```ts
import { createLocalReq } from 'payload'

const req = await createLocalReq({}, payload)
// `null` on a database without transactions.
const transactionID = (await payload.db.beginTransaction())!
req.transactionID = transactionID
await payload.create({ collection: 'exports', data: {}, req })

const deferral = await deferUntilCommitted(payload, req, (workReq) => notify(workReq))
await payload.db.commitTransaction(transactionID)
if (deferral.status === 'deferred') {
  const result = await deferral.completion
}
```

A hook can also hand `completion` to its caller, which awaits it once the operation has returned. By then it has settled, because the commit waits for the work.

### Deferred work delays the operation and is not durable

After the commit, the callbacks of a transaction run one after another in the order they were registered, and `commitTransaction` resolves when the last one has finished. The operation that owns the transaction therefore returns after its deferred work, and so does the HTTP response. There is no timeout: work that never settles keeps the operation from returning.

Pending work exists only in the memory of the process. When the process exits or crashes between the commit and the work, the work is lost and nothing records that it was due.

Keep deferred work short, and for work that must happen, or that takes long, use it only to hand over to something durable: queue a job with Payload's job queue from the deferred work, and let a worker do the rest. A queue also gives you retries, which this library does not have.

### Register a callback for a transaction id

```ts
runAfterCommit(
  payload: Payload,
  transactionID: number | string,
  run: () => Promise<void>,
  onDropped?: () => void,
): void
```

`runAfterCommit` registers `run` for a transaction id from `getTransactionID`. After the commit `run` is called. On a rollback, or a commit that throws, `run` is not called and `onDropped` is called instead. An error from `run` or `onDropped` is logged with `payload.logger.error` and does not reach the operation.

The transaction must be open when the work is registered. Take the id from `getTransactionID` and register without awaiting anything in between.

| Registered | What happens |
|---|---|
| While the transaction is open | `run` is called after the commit, or `onDropped` when there is none |
| After the transaction was committed or rolled back, for an id that is no transaction, or on a database without transactions | Throws `TransactionNotOpenError`. Nothing is registered, and neither `run` nor `onDropped` is called |
| From inside a `run` callback of the same transaction | Runs after the callbacks registered before it, before `commitTransaction` returns |
| From inside an `onDropped` handler of the same transaction | Its `onDropped` is called at once and `run` is not called |

### A request outside the transaction

```ts
withoutTransaction(req: PayloadRequest): PayloadRequest
```

`withoutTransaction` returns an object that reads and writes through to `req` for everything (user, locale, context) except two properties it keeps for itself: `transactionID`, which starts empty, and the data loader Payload uses to populate relationships. Operations given this object open and commit their own transactions, and they do not change `req.transactionID`.

Use it for work that runs after the request's transaction has ended, which `deferUntilCommitted` does for you, and for pieces of work that run at the same time, because MongoDB rejects concurrent commands on one transaction.

On SQLite with transactions, do not write through it while the request's transaction is still open. SQLite allows one writer, so the write waits for the transaction, and the transaction is waiting for your hook.

### When deferred work is dropped, or runs without a commit

A `commitTransaction` that resolves does not always mean the data is stored. The wrapper around it runs the callbacks only when all of the following hold, and calls `onDropped` otherwise:

- The adapter still held the transaction when it was asked to commit. Payload's adapters return without an error for a transaction that is gone. That happens after a nested operation on the same request failed: Payload rolls the whole transaction back, even when the caller caught the error.
- On MongoDB, the server had not aborted the transaction.
- On Postgres and SQLite, the transaction could still run a statement right before the commit. The wrapper sends one `SELECT 1` to find out, and only when work is waiting. A Postgres transaction cannot run a statement after one of its statements failed, even if the failure was caught, and Postgres then answers `COMMIT` with a rollback and no error. A transaction whose connection is lost cannot either. The library logs the reason with `payload.logger.error`, because the adapter reports nothing. The operation itself still resolves, as it does without this library.

That leaves two cases in which callbacks run although the data may not be stored:

1. **Payload before 3.95.0 on Postgres or SQLite, when the `COMMIT` statement itself fails**, for example with a serialization failure under `SERIALIZABLE` or a connection lost at that moment. The adapter swallows the error, `commitTransaction` resolves, and the callbacks run. Payload 3.95.0 passes the error on ([payloadcms/payload#19159](https://github.com/payloadcms/payload/pull/19159)), so the commit throws and the callbacks are dropped. MongoDB reports a failed commit on every supported version.
2. **A transaction that ends without the wrappers seeing it**, because host code called a saved reference to the adapter's original method or ended the transaction on the database client. While callbacks are pending, the library checks every 2 seconds whether their transactions are still in the adapter's registry. For one that is gone, it can no longer tell whether it was committed. It runs the callbacks and logs a warning, because follow-up work that silently never runs is harder to notice than work that fails on a missing document. The timer of this check does not keep the process alive.

## Detecting transactions

### Is this request in a transaction?

```ts
getTransactionID(payload: Payload, req): Promise<number | string | undefined>
hasActiveTransaction(payload: Payload, req): Promise<boolean>
```

`getTransactionID` returns the id of the open transaction `req` is part of, or `undefined`. `hasActiveTransaction` returns whether there is one.

Reading `req.transactionID` yourself does not answer the question. Besides an id it can hold:

- a promise for the id, while Payload is opening the transaction;
- a promise for `null`, on an adapter without transactions;
- an empty object, after the request populated a relationship (Payload's data loader, which loads related documents, rewrites the field);
- the id of a transaction that has ended.

The helpers count a value as an open transaction only when it is a string or number and the adapter of `payload` still lists that transaction as open.

### Does the database have transactions?

```ts
supportsTransactions(payload: Payload): Promise<boolean>
warnIfNoTransactions(payload: Payload, options: { plugin: string }): Promise<boolean>
```

A plugin that writes several documents in one operation relies on a transaction to store all of them or none. Payload's adapters run without one and report nothing (see [What you get per database](#what-you-get-per-database)), and a failure halfway then leaves the earlier writes in place. `warnIfNoTransactions` tells the host at startup:

```ts
import type { Plugin } from 'payload'

import { warnIfNoTransactions } from '@xtr-dev/payload-tx'

export const billingPlugin = (): Plugin => (config) => ({
  ...config,
  onInit: async (payload) => {
    await config.onInit?.(payload)
    await warnIfNoTransactions(payload, { plugin: '@xtr-dev/payload-billing' })
  },
})
```

Both functions resolve with whether the database has transactions. `supportsTransactions` logs nothing. It asks the adapter to open a transaction and, when one was opened, rolls it back at once, so nothing is written and nothing stays open. The answer is found once per Payload instance and remembered. Call either function when the database is connected, which it is in `onInit`.

`warnIfNoTransactions` logs with `payload.logger.warn` when there are none:

| Database | Warning |
|---|---|
| MongoDB whose connection string names no replica set | MongoDB is running without transactions, so writes spanning several documents are not atomic. Running MongoDB as a replica set (a single node is enough) with `replicaSet` in the connection URL enables transactions. |
| SQLite | Writes spanning several documents are not atomic on this database (SQLite). |
| Anything else, such as Postgres or MongoDB with `transactionOptions: false` | The database adapter "postgres" is running without transactions, so writes spanning several documents are not atomic on this database. |

Every warning ends with the plugins it is about and how to turn it off: `Reported for: @xtr-dev/payload-billing. Set PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true to silence this warning.`

- The warning is logged once per Payload instance per process, even when several plugins call. It names the plugins that had called by then: the first one, and any other that called while the database was still being checked.
- A host that runs without transactions on purpose sets the environment variable `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING` to `true` or `1`. The functions still return `false`.
- When the check itself fails, for example because the database cannot be reached, both functions reject with the adapter's error and log no warning. The next call checks again.

The SQLite warning does not suggest `transactionOptions`, although that option turns transactions on, because Payload advises against it.

## Running your own SQL in the transaction

`claimUpdate` covers equality conditions. For a conditional statement it cannot express, such as taking units from a counter, send your own statement and make it join the request's transaction.

### SQL helpers

These work on Postgres and SQLite. A hypothetical `products` collection with a number field `unitsLeft`:

```ts
import {
  executeSqlUpdate,
  resolveSqlTable,
  sqlIdentifier,
  sqlIdLiteral,
  sqlLiteral,
  toSnakeCase,
} from '@xtr-dev/payload-tx'

const column = toSnakeCase('unitsLeft') // 'units_left'
const table = resolveSqlTable(payload, toSnakeCase('products'), ['id', column])
if (!table) {
  // MongoDB, or the table or column is not there. There is no atomic statement to send.
  throw new Error('Cannot take units atomically on this database')
}

const unitsLeft = sqlIdentifier(column)
const taken = await executeSqlUpdate(
  payload,
  req,
  `UPDATE ${table} SET ${unitsLeft} = ${unitsLeft} - ${sqlLiteral(payload, units)}
   WHERE "id" = ${sqlIdLiteral(payload, id)} AND ${unitsLeft} >= ${sqlLiteral(payload, units)}
   RETURNING "id"`,
)
```

`taken` is `true` when a row was changed and `false` when fewer than `units` were left.

| Function | What it does |
|---|---|
| `toSnakeCase(value)` | Converts a collection slug or field name to the table or column name Payload's Drizzle adapters derive from it: `workflow-runs` and `workflowRuns` both become `workflow_runs`. |
| `resolveSqlTable(payload, defaultTableName, columns?)` | Returns the quoted table name, with the Postgres schema when the adapter uses one. Pass the name Payload derives by default (`toSnakeCase(slug)`), also for a collection with a custom `dbName`: the function returns the custom name. `columns` are column names, not field names. Returns `undefined` when the adapter is not a Drizzle adapter or the table or a column is missing. Localized fields and fields with `hasMany` are stored in other tables, so their columns are missing. When it returns `undefined`, decide in your plugin whether to fail or to use a weaker fallback. |
| `executeSqlUpdate(payload, req, sql)` | Runs one statement in the transaction of `req`, or on its own when `req` has no open transaction. Returns `true` when the statement returned at least one row, so the statement must end in a `RETURNING` clause: without one the result is always `false`. It is written for `UPDATE`. Throws an `Error` on an adapter that is not a Drizzle adapter. |
| `sqlLiteral(payload, value)` | Writes a value as a literal for the database of `payload`: `null` as `NULL` (compare with `IS NULL`), booleans as `TRUE` and `FALSE`, a finite number, a `Date` as its ISO 8601 text, text as a quoted string. |
| `sqlIdLiteral(payload, id)` | Writes a document id as a literal. It does not convert the id. The literal has the type of the value you pass, and Postgres refuses to compare a column with a literal of another type (an integer column with `'abc'`), so pass the id in the type the collection uses. Text ids can hold any characters, such as `user@example.com`. |
| `sqlIdentifier(name)` | Quotes a table or column name. |

The adapter's `execute` takes SQL text without parameters, so every value must go through `sqlLiteral` or `sqlIdLiteral`. What they guard against:

- Text is quoted with its single quotes doubled. On Postgres, text with a backslash is written as an escape string (`E'…'` with the backslashes doubled), which Postgres reads the same whether its setting `standard_conforming_strings` is on or off. With the setting off, a backslash before the closing quote of an ordinary literal would keep the literal open, and the text after it would be read as SQL. Because of this difference, a literal is only valid for the database of the `payload` it was made with.
- A negative number is written in parentheses, as `(-1)`. Placed directly after a minus sign, `-1` would form `--`, which starts a comment that hides the rest of the statement, its `WHERE` clause included.

When the database refuses a statement, `executeSqlUpdate` throws an error whose message is `The database refused the statement:` followed by the database's reason, and whose `cause` is the database's own error. The statement and its values are not in the message.

A statement that fails does not make the request's transaction unusable. A failed statement normally leaves a Postgres transaction able only to roll back, and Postgres answers the later `COMMIT` with a rollback and no error, so `payload.create` would resolve with a document that was never stored. `executeSqlUpdate` therefore wraps a statement that joins a Postgres transaction in a savepoint (a point inside the transaction that can be rolled back to; two extra round trips) and rolls back to it on failure. SQLite undoes a failed statement by itself and leaves the transaction as it was.

Statements sent through `executeSqlUpdate` on one transaction run one after another. The savepoint does not protect statements you send another way, so do not run those on the same transaction at the same time.

### The transaction handle

```ts
getTransactionSession<TSession = unknown>(payload: Payload, req): Promise<TSession | undefined>
```

`getTransactionSession` returns the handle of the request's open transaction: the Drizzle transaction on Postgres and SQLite, and the `ClientSession` on MongoDB, which you pass as `{ session }` to a Mongoose model. Prefer `executeSqlUpdate` for SQL. Use the handle for what it cannot do, such as a MongoDB update with an operator like `$inc`:

```ts
import type { MongooseAdapter } from '@payloadcms/db-mongodb'
import type { ClientSession } from 'mongodb'

const session = await getTransactionSession<ClientSession>(payload, req)
await (payload.db as unknown as MongooseAdapter).collections.products.updateOne(
  { _id: id, unitsLeft: { $gte: units } },
  { $inc: { unitsLeft: -units } },
  { session },
)
```

`ClientSession` is a type of the `mongodb` driver package. The function returns `undefined` when the request has no open transaction or the adapter keeps no registry of its transactions, and your statement then runs and commits on its own. A statement you send on a Postgres transaction yourself has no savepoint around it, so a failure leaves the transaction able only to roll back.

## Testing against all three databases

`@xtr-dev/payload-tx/testing` selects the test database from environment variables and gives every Payload config an empty database of its own. It is written for Vitest.

It imports `@payloadcms/db-sqlite`, `@payloadcms/db-postgres` and `@payloadcms/db-mongodb`, so install all three as dev dependencies, also when you test on one database. Install `mongodb-memory-server` (10 or later) too if you use the in-memory MongoDB.

| Variable | Meaning |
|---|---|
| `DATABASE_ADAPTER` | `sqlite` (default), `postgres` or `mongodb` |
| `DATABASE_URI` | Postgres: required. A connection string whose user may create databases. The tests create their own databases on that server and do not write to the one the string names. MongoDB: optional. When set it must contain `?replicaSet=<name>`. When not set, an in-memory replica set is started. SQLite: not used |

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

   it('has transactions exactly when the setup says so', () => expectTransactions(payload))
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
| `expectTransactions(payload, { transactions? })` | Throws unless the instance has transactions exactly when the setup says it should. Call it from one test per suite. Without it, a suite of rollback tests passes on a MongoDB that runs without transactions, because nothing is rolled back and nothing fails. |
| `testUsesTransactions({ transactions? })` | Returns whether an instance built with these options is expected to have transactions: the option when given, otherwise `true` except on SQLite. |
| `testAdapterName()` | Returns `'sqlite'`, `'postgres'` or `'mongodb'` from `DATABASE_ADAPTER`, and throws for another value. |
| `globalSetup` | Prepares the run and returns its teardown. It removes the SQLite directory and drops the run's Postgres databases afterwards. It refuses a MongoDB `DATABASE_URI` without `replicaSet`. On a MongoDB server given through `DATABASE_URI` the run's databases stay, so use a server you throw away. |
| `DATABASE_ADAPTER_ENV`, `DATABASE_URI_ENV` | The names of the two environment variables. |

Postgres and MongoDB runs need the global setup. A SQLite run works without it.

The Postgres adapter is given `lock_timeout=5000`. A write that waits on a lock held by its own request, such as a [`claimUpdate` without `req`](#claiming-a-document), then fails after 5 seconds with the database's reason and does not hang the test.

## Limits and caveats

- `claimUpdate` skips hooks, access control, validation and versions. It takes equality conditions only, on top-level fields of the types listed under [What it accepts](#what-it-accepts). Fields in groups, arrays, blocks or locales are not supported.
- Deferred work delays the operation, has no timeout and no retry, and is lost when the process dies. See [Deferred work delays the operation and is not durable](#deferred-work-delays-the-operation-and-is-not-durable).
- Deferred work can run for data that was not stored, in the two cases under [When deferred work is dropped, or runs without a commit](#when-deferred-work-is-dropped-or-runs-without-a-commit).
- The adapter's `commitTransaction` and `rollbackTransaction` are replaced on the first after-commit registration. Code that saved a reference to the original methods before that bypasses the wrappers.
- SQLite by default, and MongoDB without a replica set in the connection string, have no transactions. There `deferUntilCommitted` returns `'no-transaction'`, `runAfterCommit` throws, and nothing undoes earlier writes when a later step fails. The library does not undo them either.
- The SQL helpers do not work on MongoDB: `resolveSqlTable` returns `undefined` and the others throw.
- On a third-party adapter, `claimUpdate` throws `AtomicUpdateUnavailableError`. An adapter that keeps no `sessions` registry of open transactions cannot be asked whether a transaction is open, so a string or number in `req.transactionID` counts as open, `runAfterCommit` accepts any id, and the 2-second check does not run. Work registered there for an id that is never committed through the adapter is never called, and nothing is logged.
- Vercel Postgres and D1 are not tested.
- Several copies of the library in one process share their state. A bundler can load the package twice, and two plugins can each bring a copy. All copies keep pending work and the startup warning in one place on `globalThis` and wrap an adapter once. The shared state has a layout version. A future release that changes the layout keeps its own state and adds its own wrappers, and a host that has both layouts installed can get the startup warning once from each.

## Troubleshooting

**An operation hangs on Postgres or MongoDB, or fails with `canceling statement due to lock timeout`.** A write was sent outside the request's transaction for a document that the transaction has locked. Pass `req` to `claimUpdate`, to `executeSqlUpdate` and to every Local API call in the hook.

**An operation never returns after `deferUntilCommitted`.** The hook awaits `completion`, or the deferred work never settles. See [Defer work from a hook](#defer-work-from-a-hook).

**`claimUpdate` returns `false` for a document the hook just created.** On Postgres, a claim without `req` cannot see a row of an uncommitted transaction. Pass `req`.

**`TransactionNotOpenError`.** `runAfterCommit` was given the id of a transaction that has ended or that never existed. Take the id from `getTransactionID` right before registering, or use `deferUntilCommitted`, which reports this as a status.

**Deferred work never runs on SQLite.** There is no transaction, so `deferUntilCommitted` returns `'no-transaction'` without calling the work. Call it yourself in that branch.

## Internals, contributing and license

- [INTERNALS.md](https://github.com/xtr-dev/payload-tx/blob/main/INTERNALS.md): the undocumented parts of Payload the library reads, and the test that pins each one.
- [CONTRIBUTING.md](https://github.com/xtr-dev/payload-tx/blob/main/CONTRIBUTING.md): running the tests on each database, and releases.
- [CHANGELOG.md](https://github.com/xtr-dev/payload-tx/blob/main/CHANGELOG.md): what changed per version.
- [Issues](https://github.com/xtr-dev/payload-tx/issues).

MIT
