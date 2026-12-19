# Payload Transactions

<p align="center">
  <img src="https://raw.githubusercontent.com/xtr-dev/payload-tx/main/.github/assets/logo.svg" width="96" height="96" alt="">
</p>
<p align="center">
  <a href="https://www.npmjs.com/package/@xtr-dev/payload-tx"><img src="https://img.shields.io/npm/v/@xtr-dev/payload-tx" alt="npm version"></a>
  <a href="https://github.com/xtr-dev/payload-tx/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://github.com/xtr-dev/payload-tx/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status on main"></a>
  <a href="https://payloadcms.com"><img src="https://img.shields.io/npm/dependency-version/@xtr-dev/payload-tx/peer/payload" alt="Payload peer dependency range"></a>
  <a href="https://github.com/xtr-dev/payload-tx/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/@xtr-dev/payload-tx" alt="licence"></a>
  <a href="https://plugins.xtr.dev/tx/"><img src="https://img.shields.io/badge/docs-plugins.xtr.dev-informational" alt="documentation"></a>
</p>

Database transaction helpers for authors of Payload CMS 3 plugins, on Postgres, SQLite and MongoDB.

The examples on this page are about one plugin, which adds a `reports` collection: each document is a report waiting to be built and has a `status`. A plugin like it usually needs two things that Payload does not provide on every version this library supports (3.37 and later):

- Claiming a document. `claimUpdate` changes a document only if it still has the values you expect, in one atomic statement, and returns whether it did. Say several workers (a worker is any code of yours that picks up reports, such as a job task) try to move the same report from `pending` to `running`. One of them gets `true`, so the report is built once.

  Outside a transaction the others get `false`, on all three databases. Inside a transaction they get `false` on Postgres and an error on MongoDB, and on SQLite the second operation fails before it reaches its claim (see [Concurrent claims](#concurrent-claims)).

  A read followed by a write, done by hand, lets two workers win. So does `payload.db.updateOne({ where })` on Postgres and SQLite, where it is a select followed by an update.

  `claimUpdate` sends its own single `UPDATE` there, so the result does not depend on which Payload version the host application (the Payload app your plugin is installed in) has. [INTERNALS.md](https://github.com/xtr-dev/payload-tx/blob/main/INTERNALS.md#why-claimupdate-does-not-use-payloads-conditional-update) explains why it does not use the `atomic` option of `payload.db.updateOne`.
- Running work after the commit. A hook runs inside the transaction of the operation that fired it. An email or a webhook sent from the hook, or a message put on an external queue, can therefore be about a document that is rolled back a moment later.

  `deferUntilCommitted` holds such work back until the transaction has committed, and drops it when the transaction is rolled back. (In [two cases](#when-deferred-work-runs-without-a-commit) the library cannot see how a transaction ended, and the work can run after a rollback.) A job for Payload's own job queue needs no deferring: [queue it in the hook with `req`](#deferred-work-delays-the-operation-and-is-not-durable).

A worker that claims a report, as a task for Payload's job queue:

```ts
import type { TaskConfig } from 'payload'

import { claimUpdate } from '@xtr-dev/payload-tx'

// The plugin adds this task to `jobs.tasks` of the Payload config. `buildReport` is your own function.
export const buildReportTask: TaskConfig<{ input: { reportId: string }; output: object }> = {
  slug: 'buildReport',
  inputSchema: [{ name: 'reportId', type: 'text', required: true }],
  handler: async ({ input, req }) => {
    // A task handler has no transaction. Inside a hook, add `req` to these options, so that the
    // claim joins the hook's transaction.
    const won = await claimUpdate(req.payload, {
      collection: 'reports',
      id: input.reportId,
      onlyIf: { status: 'pending' },
      set: { status: 'running' },
    })
    if (won) {
      await buildReport(req.payload, input.reportId)
      await req.payload.update({ collection: 'reports', id: input.reportId, data: { status: 'done' } })
    }
    return { output: {} }
  },
}
```

A report whose build throws stays `running`. [Claiming a document](#claiming-a-document) shows how another worker takes it over.

Work deferred from an `afterChange` hook of `reports`, where `doc` and `req` are the hook's arguments and `sendWebhook` is your own function:

```ts
import type { PayloadRequest } from 'payload'
import { deferUntilCommitted } from '@xtr-dev/payload-tx'

// `workReq` is `req` without its transaction, which has ended by the time the work runs.
const notify = (workReq: PayloadRequest) => sendWebhook(workReq.payload, doc.id)
const deferral = await deferUntilCommitted(req.payload, req, notify)
if (deferral.status === 'no-transaction') {
  // The database has no transactions (SQLite by default, MongoDB without a replica set): the
  // report is already stored and nothing was deferred, so the hook does the work itself.
  await notify(req)
}
```

The [quick start](#quick-start) has a claim and deferred work in one hook, with the imports and the collection.

The other exports support these two:

- `runAfterCommit` is `deferUntilCommitted` for a transaction id instead of a request.
- `getTransactionID` and `hasActiveTransaction` tell whether a request is in an open transaction.
- `supportsTransactions` and `warnIfNoTransactions` tell whether the database has transactions, and warn the host at startup when it has none.
- The SQL helpers (`executeSqlUpdate` and the `sql…` functions) run a conditional SQL statement of your own inside the request's transaction.
- `@xtr-dev/payload-tx/testing` is a Vitest setup for running a plugin's tests on all three databases.

The library does not start or commit transactions for you (use `payload.db.beginTransaction` and `payload.db.commitTransaction`), and it is not a job queue. It does not give transactions to a database that has none: there, earlier writes stay when a later step fails.

Versions before 1.0 may contain breaking changes in a minor release. The [changelog](https://github.com/xtr-dev/payload-tx/blob/main/CHANGELOG.md) lists them.

## Install

```bash
pnpm add @xtr-dev/payload-tx
```

`npm install` and `yarn add` work the same way.

- `payload` `^3.37.0`, a peer dependency. CI runs the tests on 3.37.0 and on the version pinned in the `devDependencies` of [`package.json`](https://github.com/xtr-dev/payload-tx/blob/main/package.json). Before Payload 3.95.0, a `COMMIT` that fails on Postgres or SQLite goes unnoticed, and deferred work [runs anyway](#when-deferred-work-runs-without-a-commit).
- Node.js `^22.23.5`, `^24.22.3` or `>=26.13.1`. The package is ESM only.
- The package depends on no database adapter. Only `@xtr-dev/payload-tx/testing` imports them.

A plugin lists the package under `dependencies`, so the host application does not install it. There is nothing to register: no entry in `plugins`, no migration, no import map entry and no generated types. An application can call the helpers from its own hooks in the same way a plugin does.

Two plugins can each bring a copy of the package. The copies share their state (pending work and the startup warning are kept in one place on `globalThis`), and the adapter is wrapped once. Only the error classes are not shared. [Types and errors](#types-and-errors) says how to catch them across copies.

## Limits and risks

- Inside a hook, always pass `req` to `claimUpdate`. Without `req` the claim runs outside the hook's transaction, and on a database with transactions it can wait for that transaction while the transaction waits for the hook, so the operation hangs. See [Pass `req` inside a hook](#pass-req-inside-a-hook).
- `claimUpdate` writes straight to the database. It runs no hooks, no access control and none of Payload's field validation. It writes any top-level scalar field you name, including the `email` and the hidden `hash` of an auth collection. Never build `collection`, `set` or `onlyIf` from request input without checking what the user may change.
- `claimUpdate` refuses a collection with drafts. It throws an `Error` for a collection with `versions.drafts`, on every database and before anything is written. Keep the fields you claim on in a collection without drafts. See [What it accepts](#what-it-accepts).
- On MongoDB, a claim inside a transaction throws when it loses. The loser gets a write conflict instead of `false`, and the server aborts its transaction. See [Concurrent claims](#concurrent-claims).
- The library replaces two methods of the database adapter. Payload has no after-commit event. The first time work is deferred on a Payload instance, the library replaces `payload.db.commitTransaction` and `payload.db.rollbackTransaction` with wrappers that call the originals. Host code that saved a reference to the original methods earlier does not go through the wrappers. When such code ends a transaction, the library cannot tell whether it was committed, and [the deferred work can run although the transaction was rolled back](#when-deferred-work-runs-without-a-commit).
- The library reads adapter internals. `req.transactionID` alone does not say whether a request is in a transaction, so the helpers ask the adapter's own registry of open transactions, which Payload does not document. [INTERNALS.md](https://github.com/xtr-dev/payload-tx/blob/main/INTERNALS.md) lists every internal the library reads and the test that fails when it changes.
- Deferred work is held in memory and delays the operation. The operation, and its HTTP response, do not return until the deferred work has finished. There is no timeout, and the work is lost when the process dies first. See [Deferred work delays the operation and is not durable](#deferred-work-delays-the-operation-and-is-not-durable).

## Contents

- [What you get per database](#what-you-get-per-database)
- [Quick start](#quick-start)
- [API overview](#api-overview)
- [Claiming a document](#claiming-a-document)
- [Running work after the commit](#running-work-after-the-commit)
- [Detecting transactions](#detecting-transactions)
- [Running your own SQL in the transaction](#running-your-own-sql-in-the-transaction)
- [Testing against all three databases](#testing-against-all-three-databases)
- [Troubleshooting](#troubleshooting)
- [Internals, contributing and license](#internals-contributing-and-license)

## What you get per database

Whether a hook runs in a transaction depends on the database and on how the host configured it. `claimUpdate` is atomic in every row.

| Database | Operations run in a transaction | `deferUntilCommitted` returns | SQL helpers | `warnIfNoTransactions`, when called |
|---|---|---|---|---|
| Postgres | Yes. With `transactionOptions: false` on the adapter: no, as in the SQLite row | `'deferred'`: the work runs after the commit | Yes | Logs nothing |
| MongoDB, connected to a named replica set | Yes | `'deferred'` | No | Logs nothing |
| MongoDB, no replica set name | No. The adapter turns transactions off without saying so | `'no-transaction'`: you run the work yourself | No | Logs a warning |
| SQLite | No. With `transactionOptions` on the adapter: yes, as in the Postgres row | `'no-transaction'` | Yes | Logs a warning |

Payload's MongoDB adapter keeps transactions only when the connection has a replica set name, which normally comes from `?replicaSet=rs0` in the connection string. To see which row your setup is in, call [`supportsTransactions(payload)`](#does-the-database-have-transactions).

With a `mongodb+srv://` string, as Atlas hands out, the driver reads the name from the cluster's DNS record, so an Atlas replica set is in the named row without the parameter. That was read from the driver's source and not run against Atlas ([details](https://github.com/xtr-dev/payload-tx/blob/main/INTERNALS.md#how-the-mongodb-adapter-decides-about-transactions)).

[Payload's documentation](https://payloadcms.com/docs/database/transactions) advises against `transactionOptions` on SQLite, because it "can cause database locking issues".

The tests run on `@payloadcms/db-postgres` (Postgres 16), `@payloadcms/db-sqlite` and `@payloadcms/db-mongodb` (MongoDB 7, as a replica set and as a single server without one). Payload's Vercel Postgres and D1 adapters report the same adapter names as the Postgres and SQLite adapters (`postgres` and `sqlite`), so the library treats them alike, but no test runs on them.

On a database adapter that is not Payload's own, `claimUpdate` throws `AtomicUpdateUnavailableError` and the SQL helpers do not work. [INTERNALS.md](https://github.com/xtr-dev/payload-tx/blob/main/INTERNALS.md#database-adapters-that-are-not-payloads-own) says what the other functions do there.

## Quick start

This is the `reports` plugin with a log line in place of the webhook. It makes two separate claims. The hook claims the checkbox field `notified`, so that it logs one line per report however often the report is saved, and defers that line until the report is stored. A script then lets two callers race for the report's `status`, as two workers would.

1. Install the package in your plugin, as under [Install](#install).

2. Write the plugin:

   ```ts
   // reportsPlugin.ts
   import type { CollectionAfterChangeHook, PayloadRequest, Plugin } from 'payload'

   import { claimUpdate, deferUntilCommitted, warnIfNoTransactions } from '@xtr-dev/payload-tx'

   // Logs one line per report, after the report is stored, however often the report is saved.
   const notifyOnce: CollectionAfterChangeHook = async ({ doc, req }) => {
     // Inside a hook, pass `req`, so that the claim joins the hook's transaction.
     const first = await claimUpdate(req.payload, {
       collection: 'reports',
       id: doc.id,
       onlyIf: { notified: false },
       set: { notified: true },
       req,
     })
     if (!first) {
       return doc
     }

     // Keep this short: the operation does not return until `notify` has finished.
     const notify = async (workReq: PayloadRequest): Promise<void> => {
       workReq.payload.logger.info(`Report ${doc.id} is stored`)
     }
     const deferral = await deferUntilCommitted(req.payload, req, notify)
     if (deferral.status === 'no-transaction') {
       // The database has no transactions, so the document is already stored.
       await notify(req)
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
           { name: 'status', type: 'select', defaultValue: 'pending', options: ['pending', 'running', 'done'] },
           { name: 'notified', type: 'checkbox', defaultValue: false },
         ],
         hooks: { afterChange: [notifyOnce] },
       },
     ],
     onInit: async (payload) => {
       await config.onInit?.(payload)
       // The name of your package, which the warning shows to the host.
       await warnIfNoTransactions(payload, { plugin: 'my-reports-plugin' })
     },
   })
   ```

3. Add `reportsPlugin()` to the `plugins` of a Payload config. Then create a report and let two callers claim it at the same time. Any code that has the Payload instance can do this. Here it is a script next to the config:

   ```ts
   // claim.ts
   import { getPayload } from 'payload'

   import { claimUpdate } from '@xtr-dev/payload-tx'

   import config from './payload.config.js'

   const payload = await getPayload({ config })
   const created = await payload.create({ collection: 'reports', data: {} })

   // No `req` here: this code is not in a hook and has no transaction to join.
   const claim = () =>
     claimUpdate(payload, {
       collection: 'reports',
       id: created.id,
       onlyIf: { status: 'pending' },
       set: { status: 'running' },
     })
   console.log('claims:', await Promise.all([claim(), claim()]))

   const stored = await payload.findByID({ collection: 'reports', id: created.id })
   console.log('stored:', stored.status, stored.notified)
   process.exit(0)
   ```

4. Set the environment variables your config reads (database URL, secret), and run the script from the app's directory with `npx tsx claim.ts`. On Postgres, and on MongoDB as a replica set with an ObjectId in place of `1`, it prints (timestamps left out here):

   ```
   INFO: Report 1 is stored
   claims: [ true, false ]
   stored: running true
   ```

   On SQLite the same three lines follow a startup warning, because the database has no transactions: `WARN: Writes spanning several documents are not atomic on this database (SQLite). Reported for: my-reports-plugin. Set PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true to silence this warning.`

One claim wins on every database, because these claims run outside a transaction. Either claim can win, so the script can also print `[ false, true ]`. The document that `payload.create` returned to the script still has `notified: false`, because the hook's claim does not change the `doc` Payload hands back.

The two paths of the hook treat a failure in `notify` differently. Deferred work that throws is logged with `payload.logger.error` and the operation still succeeds, because its commit has happened. In the `'no-transaction'` branch the hook awaits `notify` itself, so an error there fails the operation, after the document was stored.

On both paths `notified` is already `true` when `notify` runs. A later save therefore does not retry a `notify` that threw, or work that was lost because the process died between the commit and the work. The pattern does the work at most once. When the work must be done, [queue a job in the hook](#deferred-work-delays-the-operation-and-is-not-durable) instead.

## API overview

Everything is exported from `@xtr-dev/payload-tx`. Every function that takes `payload` throws a `TypeError` when it is not a Payload instance (`resolveSqlTable` does not check). The last column lists what a function throws besides that.

Most functions take the Payload instance as their first argument, also when they take a `req`, because `req` may be `undefined` or a bare `{ transactionID }` without a `payload`.

| Function | What it does | Returns | Throws |
|---|---|---|---|
| [`claimUpdate(payload, { collection, id, set, onlyIf?, req? })`](#claiming-a-document) | Sets fields of a document if its fields in `onlyIf` have the given values | `Promise<boolean>`: whether the document was changed | `Error` for [input it cannot handle](#results-and-errors), including a collection with drafts, `AtomicUpdateUnavailableError`, the database's error |
| [`deferUntilCommitted<T>(payload, req: PayloadRequest \| undefined, work: (req: PayloadRequest) => Promise<T>)`](#defer-work-from-a-hook) | Calls `work` after the transaction of `req` has committed | Promise of a [`Deferral<T>`](#defer-work-from-a-hook) | Nothing else |
| [`runAfterCommit(payload, transactionID, run: () => Promise<void>, onDropped?: () => void)`](#register-a-callback-for-a-transaction-id) | The same for a transaction id, with a callback for a rollback | `void` | `TransactionNotOpenError` |
| [`withoutTransaction(req: PayloadRequest)`](#a-request-outside-the-transaction) | Makes a view of `req` that is in no transaction | `PayloadRequest` | Nothing |
| [`getTransactionID(payload, req)`](#is-this-request-in-a-transaction) | Finds the open transaction `req` is part of | `Promise<number \| string \| undefined>` | Nothing else |
| [`hasActiveTransaction(payload, req)`](#is-this-request-in-a-transaction) | Tells whether `req` is in an open transaction | `Promise<boolean>` | Nothing else |
| [`supportsTransactions(payload)`](#does-the-database-have-transactions) | Tells whether the database has transactions | `Promise<boolean>` | The adapter's error when the check fails |
| [`warnIfNoTransactions(payload, { plugin: string })`](#does-the-database-have-transactions) | The same, and logs a warning when it has none | `Promise<boolean>` | `TypeError` for an empty `plugin`, the adapter's error when the check fails |
| [`getTransactionSession<TSession = unknown>(payload, req)`](https://github.com/xtr-dev/payload-tx/blob/main/docs/sql.md#the-transaction-handle) | Gets the database's own handle of the transaction `req` is in | `Promise<TSession \| undefined>`: the Drizzle transaction or MongoDB `ClientSession` | Nothing else |
| [`executeSqlUpdate(payload, req, sql: string)`](https://github.com/xtr-dev/payload-tx/blob/main/docs/sql.md#sql-helpers) | Runs one SQL statement in the transaction of `req` | `Promise<boolean>`: whether the statement returned a row | `Error` on MongoDB and other adapters without SQL, `TypeError` when `sql` is not a string, `Error` with the database's error as `cause` |
| [`resolveSqlTable(payload, defaultTableName: string, columns?: string[])`](https://github.com/xtr-dev/payload-tx/blob/main/docs/sql.md#sql-helpers) | Finds a collection's table and checks that it has the columns | `string \| undefined` | Nothing |
| [`sqlLiteral(payload, value: boolean \| Date \| null \| number \| string)`](https://github.com/xtr-dev/payload-tx/blob/main/docs/sql.md#sql-helpers) | Escapes a value for an SQL statement | `string` | `Error` for a non-finite number, an invalid date, text with a NUL character, or an adapter without SQL |
| [`sqlIdLiteral(payload, id: number \| string)`](https://github.com/xtr-dev/payload-tx/blob/main/docs/sql.md#sql-helpers) | Escapes a document id for an SQL statement | `string` | As `sqlLiteral` |
| [`sqlIdentifier(name: string)`](https://github.com/xtr-dev/payload-tx/blob/main/docs/sql.md#sql-helpers) | Quotes a table or column name | `string` | `Error` for a name with a NUL character |
| [`toSnakeCase(value: string)`](https://github.com/xtr-dev/payload-tx/blob/main/docs/sql.md#sql-helpers) | Converts a slug or field name to Payload's table or column name | `string` | Nothing |

### Types and errors

Where a signature shows `req` without a type, it is `TransactionCarrier | null | undefined`:

```ts
type TransactionCarrier = Partial<Pick<PayloadRequest, 'transactionID'>>
```

A full `PayloadRequest` fits, and so does `{ transactionID }` with an id from `payload.db.beginTransaction()`. The other exported types are `ClaimUpdateArgs` and `ClaimValue` ([Claiming a document](#claiming-a-document)), `Deferral` ([Defer work from a hook](#defer-work-from-a-hook)), `SqlValue` (the values `sqlLiteral` takes), `TransactionID` (`number | string`) and `WarnIfNoTransactionsOptions`.

| Error class | Thrown by | When |
|---|---|---|
| `AtomicUpdateUnavailableError` | `claimUpdate` | The adapter is not Payload's Postgres, SQLite or MongoDB adapter, or the adapter's schema has no table for the collection or no column for a field. Nothing was written |
| `TransactionNotOpenError` | `runAfterCommit` | The adapter does not hold the given transaction as open. Nothing was registered |

Both extend `Error` and add no properties: `name` is the class name, and the details (the adapter, the transaction id) are in `message` only.

The table and column lookup reads the schema the adapter built from your config, not the database. A migration that has not run therefore does not cause `AtomicUpdateUnavailableError`: it makes the statement fail with the database's error.

Catch `AtomicUpdateUnavailableError` with `instanceof` to decide whether a read followed by a write is acceptable where the atomic statement is not available. `claimUpdate` does not make that choice for you, because two callers can then both be told they won.

`instanceof` works for an error thrown by the copy of the package your code imported, which covers a `try` around your own call. Code that receives errors from another copy's call compares `error.name` ([why](https://github.com/xtr-dev/payload-tx/blob/main/INTERNALS.md#state-shared-between-copies-of-the-library)).

## Claiming a document

```ts
interface ClaimUpdateArgs {
  collection: string
  id: number | string
  set: Record<string, ClaimValue>
  onlyIf?: Record<string, ClaimValue>
  req?: TransactionCarrier | null // see "Types and errors"
}
type ClaimValue = boolean | Date | null | number | string
```

`claimUpdate` sets the fields in `set` if every field in `onlyIf` equals the given value, in one atomic statement. It returns `true` when it changed the document. It returns `false`, having written nothing, when a condition did not hold or the document does not exist. Without `onlyIf` the only condition is that the document exists.

When several callers send the same claim and `set` makes the condition false, one of them gets `true`. What the others get is under [Concurrent claims](#concurrent-claims).

Conditions are equalities. For a range condition such as "older than", read the value, test it in your code, and claim with the value you read. This takes over a report whose worker has been silent for ten minutes, where `startedAt` is a date field of `reports`, which Payload returns as a date string and `onlyIf` accepts as one:

```ts
const report = await payload.findByID({ collection: 'reports', id })
const isStale = report.status === 'running' && Date.parse(report.startedAt) < Date.now() - 600_000
// `true` for one caller: the others find that `startedAt` is no longer what they read.
const takenOver =
  isStale &&
  (await claimUpdate(payload, {
    collection: 'reports',
    id,
    onlyIf: { status: 'running', startedAt: report.startedAt },
    set: { startedAt: new Date() },
  }))
```

`claimUpdate` creates no version, and of Payload's validation it keeps only a check on the type of each value and on the options of a select or radio field. `updatedAt` is set to the current time unless `set` gives it a value. Field names and values are not typed against your generated collection types.

### Pass `req` inside a hook

With `req`, the statement joins the request's open transaction, as in the [quick start](#quick-start). Without it, the statement runs on another connection and commits on its own. In a hook on Postgres or MongoDB, where the operation is in a transaction, a claim without `req` then does one of these:

- The document was created in the hook's transaction: the claim returns `false`, because the document is not visible outside the transaction.
- The document was changed in the transaction, and `onlyIf` holds for the values it had before: the claim waits for the transaction to end while the transaction waits for the hook to return, so the operation hangs.
- The document was changed in the transaction, and `onlyIf` holds only for the new values: the claim returns `false`, because those are not visible either.

On SQLite without `transactionOptions` there is no transaction, so `req` makes no difference. On SQLite with them, a claim without `req` throws `database is locked`.

### What it accepts

- Collections: `collection` is a collection slug. Globals are not supported: a global's slug throws an `Error` (`unknown collection`). A collection with `versions` but without drafts works: the claim creates no version, and later reads and updates see the claimed value.
- Auth and upload collections work, including the fields Payload adds to them, such as `email`, `filename` and the hidden `hash`. Nothing stops a claim from replacing a user's email address or password hash, so do not let request input choose the collection or the fields.
- Collections with drafts are refused. A collection with `versions.drafts` throws an `Error` that names the collection, before the database is touched. Payload reads such a document for `draft: true`, and at the start of every update, from its latest version. `claimUpdate` writes the collection's own table and leaves that version as it was, so the next `payload.update` would write the old value back. The error is not an `AtomicUpdateUnavailableError`, so code that falls back to a read followed by a write on that class does not do so here: move the claimed fields to a collection without drafts.
- Fields: `checkbox`, `date`, `number`, `text`, `textarea`, `email`, `code`, `select` and `radio` fields that are not localized and do not have `hasMany`. The field must be at the top level of the document's data. A field inside a `row`, a `collapsible`, a tab without a name or a `group` without a name is at the top level. A field inside a named `group`, a named tab, an `array` or `blocks` is not. Relationship, upload, JSON, point and rich text fields are not supported, because the adapters store them in another table or in a form that differs per adapter.
- Values are `string`, `number`, `boolean`, `Date` (or a date string, for a date field) and `null`. In `onlyIf`, `null` matches an empty field, which on MongoDB includes a field that was never stored. A date matches the stored moment, whatever notation it was stored in (SQLite keeps the text it was given, such as `2026-01-02` or a time with a `+01:00` offset). A `select` or `radio` field takes only its own options.
- `id` is a number or text and is converted to the type the collection uses: `'42'` finds the document with id `42`. Only `claimUpdate` converts ids. [`sqlIdLiteral`](https://github.com/xtr-dev/payload-tx/blob/main/docs/sql.md#sql-helpers) does not.

### Results and errors

For a call that does not compete with another one, the result does not depend on the database, apart from `null` conditions on MongoDB (see Values under [What it accepts](#what-it-accepts)):

| Input | Result |
|---|---|
| A condition does not hold, or no document has this id | `false` |
| An `id` no document of the collection can have (`'abc'` where ids are numbers, UUIDs or ObjectIds) | `false` |
| An unknown collection, a collection with drafts, an unknown, unsupported, localized or nested field, a value of the wrong type, a value outside a select's options, an empty `set`, an `id` that is not a number or string | Throws an `Error` before the database is touched |
| An adapter other than Payload's own | Throws `AtomicUpdateUnavailableError` before anything is written, see [Types and errors](#types-and-errors) |
| The database fails (lock timeout, serialization failure, write conflict, lost connection) | Throws, see below |

When the database fails on Postgres or SQLite, the error's message is `The database refused the statement:` followed by the database's reason, and its `cause` is the database's own error (on Postgres, `error.cause.code` is the SQLSTATE error code, such as `55P03` for a lock timeout). The statement and its values are not in the message.

The transaction of `req` stays usable, because `claimUpdate` undoes the failed statement alone, as [`executeSqlUpdate`](https://github.com/xtr-dev/payload-tx/blob/main/docs/sql.md#sql-helpers) does. On MongoDB the driver's error is thrown as it is, and a transaction of `req` is aborted by the server.

### Concurrent claims

Claims sent outside a transaction, on any of the three databases, return `true` to one caller and `false` to the others. Inside transactions, a second claim on the same document while the first is uncommitted does this:

| Database | How the claim is sent | The second claim |
|---|---|---|
| Postgres | One `UPDATE … WHERE id = … AND <conditions> RETURNING id` through the adapter's `execute` | Waits for the first transaction to end. Then returns `false` if the first committed, and `true` if it was rolled back |
| SQLite with `transactionOptions` | The same statement | Is not reached. SQLite has one writing transaction per database, and with the adapter's default client settings on a local file the second operation fails at once with `SQLITE_BUSY: database is locked` when it tries to begin its transaction |
| MongoDB | `payload.db.updateOne` with the conditions in `where`, which the adapter runs as one `findOneAndUpdate` | Throws at once, and its transaction is aborted |

**On MongoDB, let the write conflict fail the operation.** The error is the driver's `MongoServerError` with `code: 112`, `codeName: 'WriteConflict'` and the error label `TransientTransactionError`. Catching it in the hook does not save the operation: the server has aborted the transaction, every later statement on `req` fails with `NoSuchTransaction`, and so does the commit. Let it propagate, so that Payload rolls the operation back.

The code that started the operation can then run the whole operation again, in a new transaction, where the claim returns `false` once the winner has committed. Payload does not retry by itself. A plugin that wants `false` without an error makes the claim where there is no transaction, for example in a worker that calls `claimUpdate` without `req`.

## Running work after the commit

Use `deferUntilCommitted` wherever you have the `PayloadRequest`: in collection and global hooks, and in a custom endpoint, where it returns `'no-transaction'` unless your code began a transaction on the request. Use `runAfterCommit` when you have a transaction id and no request, or when you want to be told that the work was dropped.

Defer work that has an effect outside the database, and work that opens its own transaction, which cannot see the hook's uncommitted rows.

### Defer work from a hook

```ts
// What `deferUntilCommitted(payload, req, work)` resolves to.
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
- It resolves to `null` when the transaction was rolled back or its commit failed. `work` was not called. A `work` that itself returns `null` cannot be told apart from this.
- It rejects with the error `work` threw. The same error is logged with `payload.logger.error`, and it does not reach the operation, whose commit has happened.

You may ignore `completion`. The library attaches its own handler, so a rejection that nobody awaits is not an unhandled rejection.

**Do not await `completion` inside the hook.** It settles after the commit, and the commit happens after the hook returns, so the operation would never finish. Await it in code that runs after the commit, such as the code that began the transaction and has committed it.

### Register a callback for a transaction id

`runAfterCommit(payload, transactionID, run, onDropped?)` is the function `deferUntilCommitted` is built on. It registers `run` for the id of an open transaction.

After the commit `run` is called, without arguments. On a rollback, or a commit that throws, `run` is not called and `onDropped` is called instead. An error from `run` or `onDropped` is logged with `payload.logger.error` and does not reach the operation.

A helper that is handed the id of a transaction it does not own can register its follow-up without knowing where the commit happens. `buildReport` stands for your own function:

```ts
import type { Payload } from 'payload'

import { runAfterCommit } from '@xtr-dev/payload-tx'

const buildAfterCommit = (payload: Payload, transactionID: number | string, reportId: number | string) =>
  runAfterCommit(
    payload,
    transactionID,
    async () => buildReport(payload, reportId),
    () => payload.logger.info(`Report ${reportId} was rolled back and is not built`),
  )
```

The code that began the transaction with `payload.db.beginTransaction()` calls `buildAfterCommit` with that id and the report's id before it commits. Its `payload.db.commitTransaction(transactionID)` then resolves after `buildReport` has finished. `beginTransaction` returns `null` on a database without transactions, so check for that first.

The transaction must be open when the work is registered. In a hook, take the id from [`getTransactionID`](#is-this-request-in-a-transaction), which unlike `req.transactionID` only returns the id of a transaction that is open, and register right away: after an `await`, the transaction may have ended.

For a transaction that was committed or rolled back, an id that never was a transaction, or a database without transactions, `runAfterCommit` throws `TransactionNotOpenError`, registers nothing and calls neither `run` nor `onDropped`.

### A request outside the transaction

`withoutTransaction(req)` returns an object that reads and writes through to `req` for everything (user, locale, context) except two properties it keeps for itself: `transactionID`, which starts empty, and the data loader, the per-request cache Payload uses to load related documents. Operations given this object open and commit their own transactions, and they do not change `req.transactionID`.

`deferUntilCommitted` uses it for the request it hands to deferred work. Call it yourself when a hook starts several operations at the same time, and give each its own `withoutTransaction(req)`: MongoDB rejects concurrent commands on one transaction. Those operations are then outside the hook's transaction.

A write through it while the request's transaction is still open commits on its own, and stays when that transaction is rolled back. Such a write must also stay away from documents the open transaction has written.

The transaction keeps its lock until the hook returns, and the hook is waiting for the write: on Postgres the operation hangs (or fails with SQLSTATE `55P03` when the connection has a `lock_timeout`), and on MongoDB the write fails with a write conflict. On SQLite with `transactionOptions` any write fails with `SQLITE_BUSY: database is locked`, whichever document it is for.

### Deferred work delays the operation and is not durable

After the commit, the callbacks of a transaction run one after another in the order they were registered, and `commitTransaction` resolves when the last one has finished. The operation that owns the transaction therefore returns after its deferred work, and so does the HTTP response.

Work that another plugin deferred on the same transaction is in the same queue, so a slow callback of theirs delays yours. A hook that awaits the work itself, which is what happens on a database without transactions, delays the operation in the same way. There is no timeout: work that never settles keeps the operation from returning.

Pending work exists only in the memory of the process. When the process exits or crashes between the commit and the work, the work is lost and nothing records that it was due. The library does not retry.

So keep deferred work short. It suits work with an effect outside the database (an email, a webhook, a message for an external queue), which is then done at most once.

For work that must happen, or that takes long, do not defer. Queue a job with Payload's job queue inside the hook and pass `req`, which `payload.jobs.queue` accepts on every supported Payload version.

The job is then a row written in the hook's transaction: it is committed with the document, it is gone when the operation is rolled back, and a job runner cannot pick it up before the commit. In the `afterChange` hook of `reports`, for the `buildReport` task from the top of this page:

```ts
await req.payload.jobs.queue({ task: 'buildReport', input: { reportId: String(doc.id) }, req })
```

Without `req` the job is stored at once and stays after a rollback, so its task runs for a report that does not exist. On a database without transactions the job is stored at once with or without `req`, as the report is, and both stay when a later hook fails.

A task can send the email or webhook itself. Payload runs a task that throws again when the task has `retries`, so write it to be safe to repeat.

### When deferred work runs without a commit

A `commitTransaction` that resolves does not always mean the data is stored. The library checks for the cases it can detect (a transaction the adapter no longer holds, one that MongoDB aborted, one that can no longer run a statement on Postgres or SQLite) and drops the work then. [INTERNALS.md](https://github.com/xtr-dev/payload-tx/blob/main/INTERNALS.md#when-a-resolved-commit-is-not-a-commit) describes the checks.

Two cases remain in which deferred work runs although the data may not be stored:

1. Payload before 3.95.0 on Postgres or SQLite, when the `COMMIT` statement itself fails, for example with a serialization failure or a connection lost at that moment. The adapter swallows the error, so the commit looks successful and the work runs.
2. A transaction ends without the wrappers seeing it, because host code called a saved reference to the adapter's original method or ended the transaction on the database client. While work is pending, a check every 2 seconds (its timer does not keep the process alive) finds that the transaction is gone, cannot tell how it ended, and runs the work with a warning in the log.

## Detecting transactions

### Is this request in a transaction?

`getTransactionID` returns the id of the open transaction `req` is part of, or `undefined`. `hasActiveTransaction` returns whether there is one.

Reading `req.transactionID` yourself does not answer the question.

Besides an id it can hold a promise for the id while Payload is opening the transaction, a promise for `null` on an adapter without transactions, an empty object after the request populated a relationship (Payload's data loader rewrites the field), or the id of a transaction that has ended. The helpers count a value as an open transaction only when it is a string or number and the adapter of `payload` still lists that transaction as open.

### Does the database have transactions?

A plugin that writes several documents in one operation relies on a transaction to store all of them or none. In some setups Payload's adapters run without one and do not report it (see [What you get per database](#what-you-get-per-database)), and a failure halfway then leaves the earlier writes in place.

`warnIfNoTransactions` tells the host at startup. Call it from the plugin's `onInit` with the plugin's package name, as in the [quick start](#quick-start).

Both functions resolve with whether the database has transactions. `supportsTransactions` logs nothing.

The check asks the adapter to open a transaction and, when one was opened, rolls it back at once, so nothing is written and nothing stays open. The check runs once per Payload instance, which remembers the answer. Call either function when the database is connected, which it is in `onInit`.

`warnIfNoTransactions` logs with `payload.logger.warn` when there are none. The text depends on the cause: MongoDB whose client has no replica set name (the warning says that a replica set with `replicaSet` in the connection URL enables transactions), SQLite (the text is in the [quick start](#quick-start)), or another adapter without transactions, such as Postgres with `transactionOptions: false`.

Every warning ends with the plugins it is about and how to turn it off: `Reported for: my-reports-plugin. Set PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true to silence this warning.`

- The warning is logged once per Payload instance per process, even when several plugins call. It names the plugin whose call started the check and the plugins that called before the check had finished. Plugins that call later are not named.
- A host that runs without transactions on purpose sets the environment variable `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING` to `true` or `1`. The functions still return `false`.
- When the check itself fails, for example because the database cannot be reached, both functions reject with the adapter's error and log no warning. The next call checks again.

## Running your own SQL in the transaction

`claimUpdate` covers equality conditions. For a conditional statement it cannot express, such as counting down a number field, `executeSqlUpdate` runs a statement of your own inside the request's transaction on Postgres and SQLite, and `getTransactionSession` returns the transaction's handle (on MongoDB, the `ClientSession`). [docs/sql.md](https://github.com/xtr-dev/payload-tx/blob/main/docs/sql.md) has an example for each and the details of every SQL helper.

**Every value in the statement must go through `sqlLiteral` or `sqlIdLiteral`.** The adapter runs SQL text without parameters, so a value you interpolate directly is an SQL injection.

## Testing against all three databases

`@xtr-dev/payload-tx/testing` is a Vitest global setup with a `testDatabaseAdapter` that gives every test config an empty SQLite, Postgres or MongoDB database, selected with the `DATABASE_ADAPTER` environment variable. The setup steps and the exports are in [docs/testing.md](https://github.com/xtr-dev/payload-tx/blob/main/docs/testing.md). It imports all three database adapters, so a plugin that uses it installs all three as dev dependencies.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| An operation hangs on Postgres or MongoDB, or fails with `canceling statement due to lock timeout` | A write was sent outside the request's transaction for a document that the transaction has locked. Pass `req` to `claimUpdate`, to `executeSqlUpdate` and to every Local API call in the hook |
| `claimUpdate` throws `collection "…" has drafts enabled (versions.drafts)` | The collection has drafts, where a claim would be undone by the next update. This includes a plugin's collection that the host application gave drafts through the plugin's options. Turn drafts off for that collection, or claim on a field of a collection without drafts |
| `claimUpdate` returns `false` for a document the hook just created or changed | A claim without `req` cannot see what an uncommitted transaction wrote. Pass `req` |
| An operation fails with `WriteConflict` on MongoDB | Two transactions wrote the same document. See [Concurrent claims](#concurrent-claims) |
| On MongoDB, a write right after startup fails with `Unable to acquire IX lock` or `Unable to write to collection … due to catalog changes` | The database did not exist before this start, and the write came while its collections were still being created. A Payload app without this library fails the same way. Start the app or script again |
| An operation never returns after `deferUntilCommitted` | The hook awaits `completion`, or the deferred work never settles. See [Defer work from a hook](#defer-work-from-a-hook) |
| `TransactionNotOpenError` | `runAfterCommit` was given the id of a transaction that has ended or that never existed. Take the id from `getTransactionID` right before registering, or use `deferUntilCommitted`, which reports this as a status |
| Deferred work never runs on SQLite, or on MongoDB without a replica set | There is no transaction, so `deferUntilCommitted` returns `'no-transaction'` without calling the work. Call it yourself in that branch |

## Internals, contributing and license

- [docs/sql.md](https://github.com/xtr-dev/payload-tx/blob/main/docs/sql.md): the SQL helpers and the transaction handle.
- [docs/testing.md](https://github.com/xtr-dev/payload-tx/blob/main/docs/testing.md): the Vitest setup for all three databases.
- [INTERNALS.md](https://github.com/xtr-dev/payload-tx/blob/main/INTERNALS.md): the undocumented parts of Payload the library reads, and the test that pins each one.
- [CONTRIBUTING.md](https://github.com/xtr-dev/payload-tx/blob/main/CONTRIBUTING.md): running the tests on each database, and releases.
- [CHANGELOG.md](https://github.com/xtr-dev/payload-tx/blob/main/CHANGELOG.md): what changed per version.
- [Issues](https://github.com/xtr-dev/payload-tx/issues).

MIT
