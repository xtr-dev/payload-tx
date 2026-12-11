# @xtr-dev/payload-tx

Database transaction helpers for authors of Payload CMS 3 plugins, on Postgres, SQLite and MongoDB.

A plugin usually needs two things that Payload does not offer across its supported versions:

- **Claim a document.** `claimUpdate` changes a document only if it still has the values you expect, in one atomic statement, and returns whether it did. Take a plugin with a `reports` collection, where each document is a report waiting to be built and has a `status`. When several workers try to move the same report from `pending` to `running`, one gets `true` and the others get `false`, so the report is built once.

  Doing this by hand goes wrong: a read followed by a write lets two workers win. So does `payload.db.updateOne({ where })` on Postgres and SQLite, where it is a select followed by an update unless you pass an option that Payload versions before 3.90 ignore.

  On MongoDB, a claim made inside a transaction that loses to another transaction does not return `false`: it throws a write conflict and its transaction is aborted. See [Concurrent claims](#concurrent-claims).
- **Run work after the commit.** A hook runs inside the transaction of the operation that fired it. `deferUntilCommitted` holds work back until that transaction has committed, and drops it when the transaction is rolled back.

```ts
import type { CollectionAfterChangeHook, Payload, PayloadRequest } from 'payload'

import { claimUpdate, deferUntilCommitted } from '@xtr-dev/payload-tx'

// In a worker: of several callers, only one gets `true` for the same report (a document in `reports`).
export const takeReport = (payload: Payload, id: number | string): Promise<boolean> =>
  claimUpdate(payload, {
    collection: 'reports',
    id,
    onlyIf: { status: 'pending' },
    set: { status: 'running' },
  })

// In a hook of the `reports` collection: send a webhook once the new report is stored.
// `sendWebhook` is your own function.
export const afterChange: CollectionAfterChangeHook = async ({ doc, req }) => {
  const notify = (workReq: PayloadRequest) => sendWebhook(workReq.payload, doc.id)
  const deferral = await deferUntilCommitted(req.payload, req, notify)
  if (deferral.status === 'no-transaction') {
    // Default SQLite, and MongoDB without a replica set: nothing was deferred.
    await notify(req)
  }
  return doc
}
```

Around these two it has helpers that tell whether a request is in an open transaction, that warn the host application (the Payload app your plugin is installed in) at startup when its database has no transactions, and that run a conditional SQL statement of your own inside the request's transaction. `@xtr-dev/payload-tx/testing` is a Vitest setup for running a plugin's tests on all three databases.

What to know before adopting it:

- **It replaces two methods of the database adapter.** Payload has no after-commit event. The first time work is deferred on a Payload instance, the library replaces `payload.db.commitTransaction` and `payload.db.rollbackTransaction` with wrappers that call the originals. Code that saved a reference to the original methods before that bypasses the wrappers.
- **It reads adapter internals.** `req.transactionID` alone does not say whether a request is in a transaction, so the helpers ask the adapter's own registry of open transactions, which Payload does not document. [INTERNALS.md](https://github.com/xtr-dev/payload-tx/blob/main/INTERNALS.md) lists every internal the library reads and the test that fails when it changes.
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

Whether a hook runs in a transaction depends on the database and on how the host configured it.

| Database | Operations run in a transaction | `claimUpdate` | `deferUntilCommitted` | SQL helpers | Startup warning |
|---|---|---|---|---|---|
| Postgres | Yes, unless the adapter was given `transactionOptions: false` | Atomic | `'deferred'`: work runs after the commit | Yes | None |
| MongoDB, connected to a named replica set | Yes | Atomic | `'deferred'` | No | None |
| MongoDB, no replica set name | No. The adapter turns transactions off without saying so | Atomic | `'no-transaction'`: you run the work yourself | No | Logged |
| SQLite | No, unless the adapter was given `transactionOptions` | Atomic | `'no-transaction'` | Yes | Logged |

Which MongoDB row applies is decided by Payload's adapter after it has connected: it keeps transactions only when the MongoDB driver's client options hold a replica set name. The name comes from `?replicaSet=rs0` in the connection string. For a `mongodb+srv://` string without that parameter, the driver takes it from the `replicaSet` entry of the host's DNS TXT record, which Atlas publishes for replica set clusters. A host whose TXT record has no such entry gets the row without transactions. The SRV case was read from the adapter and driver source (driver 6.20) and not run against Atlas, so check your own setup with [`supportsTransactions(payload)`](#does-the-database-have-transactions) or the startup warning.

SQLite with `transactionOptions` behaves like the Postgres row, but [Payload's documentation](https://payloadcms.com/docs/database/transactions) advises against the option because it "can cause database locking issues".

The tests run on `@payloadcms/db-postgres` (Postgres 16), `@payloadcms/db-sqlite` and `@payloadcms/db-mongodb` (MongoDB 7, as a replica set and as a single server without one). Payload's Vercel Postgres and D1 adapters report the same adapter names as those two (`postgres` and `sqlite`), so the library treats them alike, but no test runs on them. On an adapter that is not Payload's own, `claimUpdate` throws; see [Limits and caveats](#limits-and-caveats).

## Requirements

- `payload` `^3.37.0`, a peer dependency. CI runs the tests on 3.37.0 and on the version pinned in the `devDependencies` of [`package.json`](https://github.com/xtr-dev/payload-tx/blob/main/package.json), 3.96.0 for release 0.1.1. Before Payload 3.95.0, after-commit work on Postgres and SQLite has one more failure case, described under [When deferred work is dropped, or runs without a commit](#when-deferred-work-is-dropped-or-runs-without-a-commit).
- Node.js `^18.20.2` or `>=20.9.0`. The package is ESM only.
- No database adapter is required by the main entry point.

A plugin lists the package under `dependencies`, so the host application does not install it. There is nothing to register: no entry in `plugins`, no migration, no import map entry and no generated types. An application can call the helpers from its own hooks in the same way a plugin does.

## Quick start

This example plugin adds a `reports` collection, in which each document is a report waiting to be built. Its hook logs a line once a new report is stored, and two workers then race to claim the report.

1. Install the package in your plugin:

   ```bash
   pnpm add @xtr-dev/payload-tx
   ```

2. Write the plugin:

   ```ts
   // reportsPlugin.ts
   import type { CollectionAfterChangeHook, PayloadRequest, Plugin } from 'payload'

   import { deferUntilCommitted, warnIfNoTransactions } from '@xtr-dev/payload-tx'

   const announceReport: CollectionAfterChangeHook = async ({ doc, operation, req }) => {
     if (operation !== 'create') {
       return doc
     }
     // Keep this short: the operation does not return until it has finished.
     const announce = async (workReq: PayloadRequest): Promise<void> => {
       workReq.payload.logger.info(`Report ${doc.id} is stored`)
     }

     const deferral = await deferUntilCommitted(req.payload, req, announce)
     if (deferral.status === 'no-transaction') {
       // The database has no transactions, so the document is already stored.
       await announce(req)
     }
     return doc
   }

   export const reportsPlugin = (): Plugin => (config) => ({
     ...config,
     collections: [
       ...(config.collections ?? []),
       {
         slug: 'reports',
         fields: [
           {
             name: 'status',
             type: 'select',
             defaultValue: 'pending',
             options: ['pending', 'running', 'done'],
           },
         ],
         hooks: { afterChange: [announceReport] },
       },
     ],
     onInit: async (payload) => {
       await config.onInit?.(payload)
       await warnIfNoTransactions(payload, { plugin: 'my-reports-plugin' })
     },
   })
   ```

3. Add `reportsPlugin()` to the `plugins` of a Payload config. Create a report with the Local API and let two callers claim it at the same time:

   ```ts
   import { claimUpdate } from '@xtr-dev/payload-tx'

   const created = await payload.create({ collection: 'reports', data: {} })

   const claim = () =>
     claimUpdate(payload, {
       collection: 'reports',
       id: created.id,
       onlyIf: { status: 'pending' },
       set: { status: 'running' },
     })
   console.log('claims:', await Promise.all([claim(), claim()]))

   const stored = await payload.findByID({ collection: 'reports', id: created.id })
   console.log('stored:', stored.status)
   ```

4. Read the output (timestamps left out here). On Postgres, and on MongoDB with an ObjectId in place of `1`:

   ```
   INFO: Report 1 is stored
   claims: [ true, false ]
   stored: running
   ```

   On SQLite the same three lines follow a startup warning, because the database has no transactions: `WARN: Writes spanning several documents are not atomic on this database (SQLite). Reported for: my-reports-plugin. Set PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true to silence this warning.`

One claim wins on every database, because these claims run outside a transaction.

The two paths of the hook treat a failure in `announce` differently. Deferred work that throws is logged with `payload.logger.error` and the operation still succeeds, because its commit has happened. In the `'no-transaction'` branch the hook awaits `announce` itself, so an error there fails the operation, after the document was stored.

## API overview

Everything is exported from `@xtr-dev/payload-tx`. Every function that takes `payload` throws a `TypeError` when it is not a Payload instance, except `resolveSqlTable`, which does not check. The Throws column lists what a function throws besides that.

| Function | Returns | Throws |
|---|---|---|
| [`claimUpdate(payload, { collection, id, set, onlyIf?, req? })`](#claiming-a-document) | `Promise<boolean>`: whether the document was changed | `Error` for input it cannot handle, `AtomicUpdateUnavailableError`, the database's error |
| [`deferUntilCommitted<T>(payload, req: PayloadRequest \| undefined, work: (req: PayloadRequest) => Promise<T>)`](#defer-work-from-a-hook) | `Promise<Deferral<T>>` | Nothing else |
| [`runAfterCommit(payload, transactionID, run: () => Promise<void>, onDropped?: () => void)`](#register-a-callback-for-a-transaction-id) | `void` | `TransactionNotOpenError` |
| [`withoutTransaction(req: PayloadRequest)`](#a-request-outside-the-transaction) | `PayloadRequest` | Nothing |
| [`getTransactionID(payload, req)`](#is-this-request-in-a-transaction) | `Promise<number \| string \| undefined>` | Nothing else |
| [`hasActiveTransaction(payload, req)`](#is-this-request-in-a-transaction) | `Promise<boolean>` | Nothing else |
| [`supportsTransactions(payload)`](#does-the-database-have-transactions) | `Promise<boolean>` | The adapter's error when the check fails |
| [`warnIfNoTransactions(payload, { plugin: string })`](#does-the-database-have-transactions) | `Promise<boolean>` | `TypeError` for an empty `plugin`, the adapter's error when the check fails |
| [`getTransactionSession<TSession = unknown>(payload, req)`](#the-transaction-handle) | `Promise<TSession \| undefined>`: the Drizzle transaction or MongoDB `ClientSession` | Nothing else |
| [`executeSqlUpdate(payload, req, sql: string)`](#sql-helpers) | `Promise<boolean>`: whether the statement returned a row | `Error` on MongoDB and other adapters without SQL, `Error` with the database's error as `cause` |
| [`resolveSqlTable(payload, defaultTableName: string, columns?: string[])`](#sql-helpers) | `string \| undefined` | Nothing |
| [`sqlLiteral(payload, value: boolean \| Date \| null \| number \| string)`](#sql-helpers) | `string` | `Error` for a non-finite number, an invalid date, text with a NUL character, or an adapter without SQL |
| [`sqlIdLiteral(payload, id: number \| string)`](#sql-helpers) | `string` | As `sqlLiteral` |
| [`sqlIdentifier(name: string)`](#sql-helpers) | `string` | `Error` for a name with a NUL character |
| [`toSnakeCase(value: string)`](#sql-helpers) | `string` | Nothing |

### Types and errors

Where a signature shows `req` without a type, it is `TransactionCarrier | null | undefined`:

```ts
type TransactionCarrier = Partial<Pick<PayloadRequest, 'transactionID'>>
```

A full `PayloadRequest` fits, and so does `{ transactionID }` with an id from `payload.db.beginTransaction()`. The other exported types are `ClaimUpdateArgs`, `ClaimValue`, `Deferral`, `SqlValue` (the values `sqlLiteral` takes), `TransactionID` (`number | string`) and `WarnIfNoTransactionsOptions`.

| Error class | Thrown by | When |
|---|---|---|
| `AtomicUpdateUnavailableError` | `claimUpdate` | The adapter is not Payload's Postgres, SQLite or MongoDB adapter, or the collection's table or a field's column cannot be found. Nothing was written |
| `TransactionNotOpenError` | `runAfterCommit` | The adapter does not hold the given transaction as open. Nothing was registered |

Both extend `Error` and add no properties: `name` is the class name, and the details (the adapter, the transaction id) are in `message` only.

```ts
import { AtomicUpdateUnavailableError, claimUpdate } from '@xtr-dev/payload-tx'

try {
  return await claimUpdate(payload, args)
} catch (error) {
  if (error instanceof AtomicUpdateUnavailableError) {
    // Decide here whether a read followed by a write is acceptable. Two callers can then both win.
    return await claimWithReadThenWrite(payload, args)
  }
  throw error
}
```

`instanceof` works for errors thrown by the copy of the package your code imported, which covers a `try` around your own call. When a process holds several copies (two plugins each bring one, or a bundler loads the package twice), each copy has its own classes, and an error thrown by one copy is not an `instanceof` the class of another. Code that receives errors from someone else's call compares `error.name`.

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

When several callers send the same claim and `set` makes the condition false, one of them gets `true`. What the others get depends on the database and on whether they are in a transaction, see [Concurrent claims](#concurrent-claims).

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

- **Collections.** `collection` is a collection slug. Globals are not supported: a global's slug throws `unknown collection`. Auth and upload collections work, including the fields Payload adds to them, such as `email`, `filename` and the hidden `hash`. A collection with `versions` works, and no version is created.
- **Not collections with drafts.** With `versions.drafts`, the claim changes the document but not its latest version. A read with `draft: true` still returns the old value, and the next `payload.update` of the document starts from that version and writes the old value back.
- **Fields.** `checkbox`, `date`, `number`, `text`, `textarea`, `email`, `code`, `select` and `radio` fields that are not localized and do not have `hasMany`. The field must be at the top level of the document's data. A field inside a `row`, a `collapsible` or a tab without a name is at the top level. A field inside a `group`, a named tab, an `array` or `blocks` is not. Relationship, upload, JSON, point and rich text fields are not supported, because the adapters store them in another table or in a form that differs per adapter.
- **Conditions** are equalities. For a range condition such as "older than", read the value and claim with the value you read, as in the second example.
- **Values** are `string`, `number`, `boolean`, `Date` (or a date string, for a date field) and `null`. In `onlyIf`, `null` matches an empty field, which on MongoDB includes a field that was never stored. A date matches the stored moment, whatever notation it was stored in (SQLite keeps the text it was given, such as `2026-01-02` or a time with a `+01:00` offset). A `select` or `radio` field takes only its own options.
- **`id`** is a number or text and is converted to the type the collection uses: `'42'` finds the document with id `42`. Only `claimUpdate` converts ids. [`sqlIdLiteral`](#sql-helpers) does not.

### Results and errors

For a call that does not compete with another one, the result does not depend on the database, apart from `null` conditions on MongoDB (above):

| Input | Result |
|---|---|
| A condition does not hold, or no document has this id | `false` |
| An `id` no document of the collection can have (`'abc'` where ids are numbers, UUIDs or ObjectIds) | `false` |
| An unknown collection, an unknown, unsupported, localized or nested field, a value of the wrong type, a value outside a select's options, an empty `set`, an `id` that is not a number or string | Throws an `Error` before the database is touched |
| An adapter other than Payload's own, or a Postgres or SQLite adapter on which the collection's table or a field's column cannot be found | Throws `AtomicUpdateUnavailableError` before anything is written |
| The database fails (lock timeout, serialization failure, write conflict, lost connection) | Throws, see below |

When the database fails on Postgres or SQLite, the error's message is `The database refused the statement:` followed by the database's reason, and its `cause` is the database's own error (on Postgres, `error.cause.code` is the SQLSTATE error code, such as `55P03` for a lock timeout). The statement and its values are not in the message. The transaction of `req` stays usable, because the statement ran inside a [savepoint](#sql-helpers). On MongoDB the driver's error is thrown as it is, and a transaction of `req` is aborted by the server.

`claimUpdate` does not fall back to a read followed by a write when it throws `AtomicUpdateUnavailableError`, because two callers could then both be told they won. [Types and errors](#types-and-errors) shows how to catch it.

### Concurrent claims

Claims sent outside a transaction, on any of the three databases, return `true` to one caller and `false` to the others. Inside transactions, a second claim on the same document while the first is uncommitted does this:

| Database | How the claim is sent | The second claim |
|---|---|---|
| Postgres | One `UPDATE … WHERE id = … AND <conditions> RETURNING id` through the adapter's `execute` | Waits for the first transaction to end, then returns `false` if the first committed |
| SQLite with `transactionOptions` | The same statement | Is not reached. SQLite has one writing transaction per database, and with the adapter's default client settings on a local file the second operation fails at once with `SQLITE_BUSY: database is locked` when it tries to begin its transaction |
| MongoDB | `payload.db.updateOne` with the conditions in `where`, which the adapter runs as one `findOneAndUpdate` | Throws at once, and its transaction is aborted |

**On MongoDB, let the write conflict fail the operation.** The error is the driver's `MongoServerError` with `code: 112`, `codeName: 'WriteConflict'` and the error label `TransientTransactionError`. Catching it in the hook does not save the operation: the server has aborted the transaction, every later statement on `req` fails with `NoSuchTransaction`, and so does the commit. Let it propagate, so that Payload rolls the operation back. The code that started the operation can then run the whole operation again, in a new transaction, where the claim returns `false` once the winner has committed. Payload does not retry by itself. A plugin that wants `false` without an error makes the claim where there is no transaction, for example in a worker that calls `claimUpdate` without `req`.

### Why not Payload's own conditional update?

`payload.db.updateOne({ where })` is atomic on MongoDB on every supported Payload version, and `claimUpdate` uses it there. On the Postgres and SQLite adapters, which are built on Drizzle, it selects the matching row and updates it in a second statement. `@payloadcms/drizzle` 3.90.0 added `options: { atomic: true }`, which does the update in one statement, but 3.89.0 and earlier ignore the option and run the two statements without an error. A caller on the supported range of Payload versions would not notice which one it got, so `claimUpdate` sends its own statement on Postgres and SQLite.

## Running work after the commit

A hook runs inside the transaction of the operation that fired it. Work with an effect outside the database (an email, a webhook, a queued job) should wait until the data is committed, and work that opens its own transaction cannot see the uncommitted rows at all.

Use `deferUntilCommitted` wherever you have the `PayloadRequest`: in collection and global hooks, and in a custom endpoint, where it returns `'no-transaction'` unless your code began a transaction on the request. Use `runAfterCommit` when you have a transaction id and no request, or when you want to be told that the work was dropped.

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
await payload.create({ collection: 'reports', data: {}, req })

const deferral = await deferUntilCommitted(payload, req, (workReq) => notify(workReq))
await payload.db.commitTransaction(transactionID)
if (deferral.status === 'deferred') {
  const result = await deferral.completion
}
```

### Register a callback for a transaction id

`runAfterCommit(payload, transactionID, run, onDropped?)` is the function `deferUntilCommitted` is built on. It registers `run` for the id of an open transaction. After the commit `run` is called, without arguments. On a rollback, or a commit that throws, `run` is not called and `onDropped` is called instead. An error from `run` or `onDropped` is logged with `payload.logger.error` and does not reach the operation.

A helper that is handed the id of a transaction it does not own can register its follow-up without knowing where the commit happens:

```ts
const sendReceiptAfterCommit = (payload: Payload, transactionID: number | string, orderId: number) =>
  runAfterCommit(
    payload,
    transactionID,
    async () => sendReceipt(orderId),
    () => payload.logger.info(`Order ${orderId} was rolled back, no receipt sent`),
  )

// The code that owns the transaction:
const transactionID = await payload.db.beginTransaction()
if (transactionID === null) {
  throw new Error('This import needs a database with transactions')
}
try {
  const order = await payload.create({ collection: 'orders', data, req: { transactionID } })
  sendReceiptAfterCommit(payload, transactionID, order.id)
  // Resolves after `sendReceipt` has finished.
  await payload.db.commitTransaction(transactionID)
} catch (error) {
  await payload.db.rollbackTransaction(transactionID)
  throw error
}
```

The transaction must be open when the work is registered. In a hook, take the id from `getTransactionID` and register without awaiting anything in between.

| Registered | What happens |
|---|---|
| While the transaction is open | `run` is called after the commit, or `onDropped` when there is none |
| After the transaction was committed or rolled back, for an id that is no transaction, or on a database without transactions | Throws `TransactionNotOpenError`. Nothing is registered, and neither `run` nor `onDropped` is called |
| From inside a `run` callback of the same transaction | Runs after the callbacks registered before it, before `commitTransaction` returns |
| From inside an `onDropped` handler of the same transaction | Its `onDropped` is called at once and `run` is not called |

### A request outside the transaction

`withoutTransaction(req)` returns an object that reads and writes through to `req` for everything (user, locale, context) except two properties it keeps for itself: `transactionID`, which starts empty, and the data loader, the per-request cache Payload uses to load related documents. Operations given this object open and commit their own transactions, and they do not change `req.transactionID`.

`deferUntilCommitted` uses it for the request it hands to deferred work. Call it yourself for pieces of work that run at the same time, because MongoDB rejects concurrent commands on one transaction.

What is written through it while the request's transaction is still open is committed on its own, and stays when that transaction is rolled back. Such a write must also stay away from documents the open transaction has written. The transaction keeps its lock until the hook returns, and the hook is waiting for the write:

- Postgres: the write waits for the lock, so the operation hangs, or fails with a lock timeout (SQLSTATE `55P03`) when the connection has a `lock_timeout`.
- MongoDB: a Local API write runs in a transaction of its own and fails with a write conflict.
- SQLite with `transactionOptions`: any write fails with `SQLITE_BUSY: database is locked`, whichever document it is for, because SQLite allows one writing transaction per database.

### Deferred work delays the operation and is not durable

After the commit, the callbacks of a transaction run one after another in the order they were registered, and `commitTransaction` resolves when the last one has finished. The operation that owns the transaction therefore returns after its deferred work, and so does the HTTP response. A hook that awaits the work itself, which is what happens on a database without transactions, delays the operation in the same way, so the two cases behave alike. There is no timeout: work that never settles keeps the operation from returning.

Pending work exists only in the memory of the process. When the process exits or crashes between the commit and the work, the work is lost and nothing records that it was due. The library does not retry.

Keep deferred work short. For work that must happen, or that takes long, defer only the step that queues a job with Payload's job queue, and let a worker do the rest:

```ts
const queueReport = async (workReq: PayloadRequest): Promise<void> => {
  // `buildReport` is a task from the `jobs.tasks` of the Payload config.
  await workReq.payload.jobs.queue({ task: 'buildReport', input: { reportId: doc.id }, req: workReq })
}

const deferral = await deferUntilCommitted(req.payload, req, queueReport)
if (deferral.status === 'no-transaction') {
  await queueReport(req)
}
```

### When deferred work is dropped, or runs without a commit

A `commitTransaction` that resolves does not always mean the data is stored. The wrapper around it runs the callbacks only when all of the following hold, and calls `onDropped` otherwise:

- The adapter still held the transaction when it was asked to commit. Payload's adapters return without an error for a transaction that is gone. That happens after a nested operation on the same request failed: Payload rolls the whole transaction back, even when the caller caught the error.
- On MongoDB, the session still reported an open transaction, and the commit did not throw. A transaction that the server aborted after a write conflict fails at its commit.
- On Postgres and SQLite, the transaction could still run a statement right before the commit. The wrapper sends one `SELECT 1` to find out, and only when work is waiting. A Postgres transaction cannot run a statement after one of its statements failed, even if the failure was caught, and Postgres then answers `COMMIT` with a rollback and no error. A transaction whose connection is lost cannot either. The library logs the reason with `payload.logger.error`, because the adapter reports nothing. The operation itself still resolves, as it does without this library.

That leaves two cases in which callbacks run although the data may not be stored:

1. **Payload before 3.95.0 on Postgres or SQLite, when the `COMMIT` statement itself fails**, for example with a serialization failure under `SERIALIZABLE` or a connection lost at that moment. The adapter swallows the error, `commitTransaction` resolves, and the callbacks run. Payload 3.95.0 passes the error on ([payloadcms/payload#19159](https://github.com/payloadcms/payload/pull/19159)), so the commit throws and the callbacks are dropped. MongoDB reports a failed commit on every supported version.
2. **A transaction that ends without the wrappers seeing it**, because host code called a saved reference to the adapter's original method or ended the transaction on the database client. While callbacks are pending, the library checks every 2 seconds whether their transactions are still in the adapter's registry. For one that is gone, it can no longer tell whether it was committed. It runs the callbacks and logs a warning, because follow-up work that silently never runs is harder to notice than work that fails on a missing document. The timer of this check does not keep the process alive.

Case 2 differs from the `'transaction-ended'` status, where nothing runs. There the work was never registered, and the caller is told. Here the work was accepted while the transaction was open, and nobody is left to tell.

## Detecting transactions

### Is this request in a transaction?

`getTransactionID` returns the id of the open transaction `req` is part of, or `undefined`. `hasActiveTransaction` returns whether there is one.

Reading `req.transactionID` yourself does not answer the question. Besides an id it can hold a promise for the id while Payload is opening the transaction, a promise for `null` on an adapter without transactions, an empty object after the request populated a relationship (Payload's data loader rewrites the field), or the id of a transaction that has ended. The helpers count a value as an open transaction only when it is a string or number and the adapter of `payload` still lists that transaction as open.

### Does the database have transactions?

A plugin that writes several documents in one operation relies on a transaction to store all of them or none. Payload's adapters run without one and report nothing (see [What you get per database](#what-you-get-per-database)), and a failure halfway then leaves the earlier writes in place. `warnIfNoTransactions` tells the host at startup. Call it from the plugin's `onInit` with the plugin's package name, as in the [quick start](#quick-start).

Both functions resolve with whether the database has transactions. `supportsTransactions` logs nothing. It asks the adapter to open a transaction and, when one was opened, rolls it back at once, so nothing is written and nothing stays open. The answer is found once per Payload instance and remembered. Call either function when the database is connected, which it is in `onInit`.

`warnIfNoTransactions` logs with `payload.logger.warn` when there are none:

| Database | Warning |
|---|---|
| MongoDB whose client has no replica set name | MongoDB is running without transactions, so writes spanning several documents are not atomic. Running MongoDB as a replica set (a single node is enough) with `replicaSet` in the connection URL enables transactions. |
| SQLite | Writes spanning several documents are not atomic on this database (SQLite). |
| Anything else, such as Postgres or MongoDB with `transactionOptions: false` | The database adapter "postgres" is running without transactions, so writes spanning several documents are not atomic on this database. |

Every warning ends with the plugins it is about and how to turn it off: `Reported for: my-reports-plugin. Set PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true to silence this warning.`

- The warning is logged once per Payload instance per process, even when several plugins call. It names the plugin whose call started the check and the plugins that called before the check had finished. Plugins that call later are not named.
- A host that runs without transactions on purpose sets the environment variable `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING` to `true` or `1`. The functions still return `false`.
- When the check itself fails, for example because the database cannot be reached, both functions reject with the adapter's error and log no warning. The next call checks again.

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
| `toSnakeCase(value)` | Converts a collection slug or field name to the table or column name Payload's Postgres and SQLite adapters derive from it: `workflow-runs` and `workflowRuns` both become `workflow_runs`. |
| `resolveSqlTable(payload, defaultTableName, columns?)` | Returns the quoted table name, with the Postgres schema when the adapter uses one. Pass the name Payload derives by default (`toSnakeCase(slug)`), also for a collection with a custom `dbName`: the function returns the custom name. `columns` are column names, not field names. Returns `undefined` on MongoDB and other adapters without SQL, or when the table or a column is missing. Localized fields and fields with `hasMany` are stored in other tables, so their columns are missing. When it returns `undefined`, decide in your plugin whether to fail or to use a weaker fallback. |
| `executeSqlUpdate(payload, req, sql)` | Runs one statement in the transaction of `req`, or on its own when `req` has no open transaction. Returns `true` when the statement returned at least one row, so the statement must end in a `RETURNING` clause: without one the result is always `false`. It runs whatever statement it is given, but only `UPDATE … RETURNING` is covered by the tests. |
| `sqlLiteral(payload, value)` | Writes a value as a literal for the database of `payload`: `null` as `NULL` (compare with `IS NULL`), booleans as `TRUE` and `FALSE`, a finite number, a `Date` as its ISO 8601 text, text as a quoted string. On SQLite a date column holds the text it was given, so a comparison with a `Date` literal only matches values stored in that same ISO form. |
| `sqlIdLiteral(payload, id)` | Writes a document id as a literal. It does not convert the id. The literal has the type of the value you pass, and Postgres refuses to compare a column with a literal of another type (an integer column with `'abc'`), so pass the id in the type the collection uses. Text ids can hold any characters, such as `user@example.com`. |
| `sqlIdentifier(name)` | Quotes a table or column name. |

The adapter's `execute` takes SQL text without parameters, so every value must go through `sqlLiteral` or `sqlIdLiteral`, which escape it for the database of the `payload` they are given. [INTERNALS.md](https://github.com/xtr-dev/payload-tx/blob/main/INTERNALS.md#how-the-sql-helpers-keep-a-statement-safe) describes the escaping rules and names the tests for them.

When the database refuses a statement, `executeSqlUpdate` throws an error whose message is `The database refused the statement:` followed by the database's reason, and whose `cause` is the database's own error. The statement and its values are not in the message. The request's transaction stays usable: on Postgres, where a failed statement otherwise leaves a transaction able only to roll back, `executeSqlUpdate` runs the statement inside a savepoint and rolls back to it. The savepoint does not cover statements you send another way, so do not run those on the same transaction at the same time.

### The transaction handle

`getTransactionSession<TSession>(payload, req)` returns the handle of the request's open transaction: the Drizzle transaction on Postgres and SQLite, and the `ClientSession` (a type of the `mongodb` driver package) on MongoDB, which you pass as `{ session }` to a Mongoose model. It returns `undefined` when the request has no open transaction or the adapter keeps no registry of its transactions. Prefer `executeSqlUpdate` for SQL. Use the handle for what it cannot do, such as a MongoDB update with an operator like `$inc`:

```ts
import type { MongooseAdapter } from '@payloadcms/db-mongodb'
import type { ClientSession } from 'mongodb'

// `undefined` without an open transaction. The update then runs and commits on its own.
const session = await getTransactionSession<ClientSession>(payload, req)
await (payload.db as unknown as MongooseAdapter).collections.products.updateOne(
  { _id: id, unitsLeft: { $gte: units } },
  { $inc: { unitsLeft: -units } },
  { session },
)
```

A statement you send on a Postgres transaction yourself has no savepoint around it, so a failure leaves the transaction able only to roll back.

## Testing against all three databases

`@xtr-dev/payload-tx/testing` is a Vitest global setup with a `testDatabaseAdapter` that gives every test config an empty SQLite, Postgres or MongoDB database, selected with the `DATABASE_ADAPTER` environment variable. It imports all three database adapters, so a plugin that uses it installs all three as dev dependencies. [docs/testing.md](https://github.com/xtr-dev/payload-tx/blob/main/docs/testing.md) has the setup steps and the exports.

## Limits and caveats

The four points under "What to know before adopting it" at the top apply throughout. Beyond those:

- `claimUpdate` takes equality conditions only, on the collections and fields listed under [What it accepts](#what-it-accepts). It does not support globals, and its writes do not last on collections with drafts.
- On MongoDB, a claim inside a transaction that loses to another transaction throws and aborts its transaction. See [Concurrent claims](#concurrent-claims).
- Deferred work has no timeout and no retry, and can run for data that was not stored in the two cases under [When deferred work is dropped, or runs without a commit](#when-deferred-work-is-dropped-or-runs-without-a-commit).
- SQLite by default, and MongoDB without a replica set name, have no transactions. There `deferUntilCommitted` returns `'no-transaction'`, `runAfterCommit` throws `TransactionNotOpenError`, and nothing undoes earlier writes when a later step fails.
- The SQL helpers do not work on MongoDB: `resolveSqlTable` returns `undefined` and the others throw.
- Vercel Postgres and D1 are not tested.
- On an adapter that is not Payload's own, `claimUpdate` throws `AtomicUpdateUnavailableError`. An adapter that keeps no `sessions` registry of open transactions cannot be asked whether a transaction is open, so a string or number in `req.transactionID` counts as open, `runAfterCommit` accepts any id, and the 2-second check does not run. Work registered there for an id that is never committed through the adapter is never called, and nothing is logged.
- Several copies of the library in one process share their state: pending work and the startup warning are kept in one place on `globalThis`, and an adapter is wrapped once. The error classes are not shared, see [Types and errors](#types-and-errors). A future release that stores this state differently will keep its own, and a host with both installed can then get the startup warning once from each.

## Troubleshooting

**An operation hangs on Postgres or MongoDB, or fails with `canceling statement due to lock timeout`.** A write was sent outside the request's transaction for a document that the transaction has locked. Pass `req` to `claimUpdate`, to `executeSqlUpdate` and to every Local API call in the hook.

**An operation fails with `WriteConflict` on MongoDB.** Two transactions wrote the same document. See [Concurrent claims](#concurrent-claims).

**An operation never returns after `deferUntilCommitted`.** The hook awaits `completion`, or the deferred work never settles. See [Defer work from a hook](#defer-work-from-a-hook).

**`claimUpdate` returns `false` for a document the hook just created.** On Postgres, a claim without `req` cannot see a row of an uncommitted transaction. Pass `req`.

**`TransactionNotOpenError`.** `runAfterCommit` was given the id of a transaction that has ended or that never existed. Take the id from `getTransactionID` right before registering, or use `deferUntilCommitted`, which reports this as a status.

**Deferred work never runs on SQLite, or on MongoDB without a replica set.** There is no transaction, so `deferUntilCommitted` returns `'no-transaction'` without calling the work. Call it yourself in that branch.

## Internals, contributing and license

- [INTERNALS.md](https://github.com/xtr-dev/payload-tx/blob/main/INTERNALS.md): the undocumented parts of Payload the library reads, and the test that pins each one.
- [CONTRIBUTING.md](https://github.com/xtr-dev/payload-tx/blob/main/CONTRIBUTING.md): running the tests on each database, and releases.
- [CHANGELOG.md](https://github.com/xtr-dev/payload-tx/blob/main/CHANGELOG.md): what changed per version.
- [Issues](https://github.com/xtr-dev/payload-tx/issues).

MIT
