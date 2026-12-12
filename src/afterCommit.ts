import type { Payload, PayloadRequest } from 'payload'

import { getDataLoader, isolateObjectProperty } from 'payload'

import type { AdapterInternals } from './adapter.js'
import type { TransactionID } from './transaction.js'

import { adapterInternals, hasSessionRegistry } from './adapter.js'
import { describeError } from './describeError.js'
import { getSharedState } from './sharedState.js'
import { inspectTransaction, isOpenTransaction, requirePayload } from './transaction.js'

/**
 * Runs work once a database transaction has committed.
 *
 * A collection or global hook runs inside the transaction of the operation that fired it
 * (on Postgres always, on MongoDB when the server supports transactions, on SQLite when
 * the adapter was given `transactionOptions`). Some work must not happen there: anything
 * that opens a transaction of its own cannot see rows the still open transaction wrote
 * (Payload's job runner, for one), and anything with an effect outside the database
 * (an email, a webhook, a queued job) would act on a document that may yet be rolled
 * back. Such work is handed to `runAfterCommit` and starts when the data it reacts to is
 * really stored.
 *
 * Payload has no "after commit" event, so the first call for a Payload instance wraps the
 * database adapter's `commitTransaction` and `rollbackTransaction`:
 * - after a successful commit, the callbacks registered for that transaction run one
 *   after another, and `commitTransaction` only resolves when they are done. The
 *   operation that owns the transaction awaits its commit, so it still waits for the
 *   deferred work, as it would have without a transaction.
 * - a rollback, or a commit that throws, drops the callbacks: an operation that did not
 *   happen has no follow-up. Work that registered an `onDropped` handler is told so, so
 *   that nothing keeps waiting for it.
 *
 * This relies on Payload calling `payload.db.commitTransaction` and
 * `payload.db.rollbackTransaction` as properties of the adapter at the moment it ends a
 * transaction, which is what lets a replaced method be seen.
 *
 * A commit that resolves is not always a commit, so three checks stand between a resolved
 * `commitTransaction` and the callbacks (see `wrapAdapter`): the adapter must still have
 * held the transaction, on MongoDB the server must not have aborted it, and on the
 * Drizzle adapters the transaction must still have been able to run a statement.
 *
 * Deferred work also depends on that commit or rollback being seen at all:
 * - work is only accepted for a transaction the adapter holds as open. A request can
 *   carry a `transactionID` that is no transaction at all, or one that has ended (see
 *   `inspectTransaction`), and work registered for it would wait forever.
 * - a transaction that leaves the adapter's registry without passing through the wrapped
 *   methods is noticed by a periodic check, which then runs the work (see
 *   `watchForUnobservedEnd`).
 */

/**
 * Thrown by `runAfterCommit` when the database adapter does not hold the given
 * transaction as open: it was committed or rolled back before the work was registered,
 * or the id never was a transaction's. There is no commit left to wait for, and whether
 * the transaction's changes were stored can no longer be told, so the work is neither run
 * nor reported as dropped.
 */
export class TransactionNotOpenError extends Error {
  constructor(transactionID: TransactionID) {
    super(
      `Database transaction ${String(transactionID)} is not open, so no work can be registered to run after its commit. Take the id from getTransactionID right before registering, or use deferUntilCommitted, which reports this case.`,
    )
    this.name = 'TransactionNotOpenError'
  }
}

type Callback = {
  /** Called instead of `run` when the transaction did not commit. */
  onDropped?: () => void
  run: () => Promise<void>
}

/**
 * A transaction the wrapped `commitTransaction` or `rollbackTransaction` is busy ending.
 *
 * While the adapter's own method is still at work the outcome is not known. Once it is,
 * `callbacks` holds the work being run (after a commit) or told that it is dropped (after
 * anything else), and work registered from inside one of those callbacks is treated the
 * same way: the transaction is over, but how it ended is known for as long as the entry
 * exists.
 */
type Ending = { callbacks: Callback[]; outcome?: 'committed' | 'dropped' }

// Shared between all copies of the library in the process (see sharedState.ts): the
// adapter is wrapped once per Payload instance, and the wrapper must find callbacks
// registered by whichever copy ran the hook.
const callbacksByPayload = getSharedState(
  'afterCommitCallbacks',
  () => new WeakMap<Payload, Map<string, Callback[]>>(),
)

const endingsByPayload = getSharedState(
  'afterCommitEndings',
  () => new WeakMap<Payload, Map<string, Ending>>(),
)

// Marks an adapter whose transaction methods are already wrapped. A global symbol, so a
// second copy of the library does not wrap them again. It carries the same version as the
// shared state's key (see sharedState.ts) and must change with it: a copy that keeps its
// callbacks in differently shaped state needs a wrapper of its own to find them.
const WRAPPED = Symbol.for('@xtr-dev/payload-tx.afterCommit.v1')

type TransactionalAdapter = {
  [WRAPPED]?: true
  commitTransaction: (id: Promise<TransactionID> | TransactionID) => Promise<void>
  rollbackTransaction: (id: Promise<TransactionID> | TransactionID) => Promise<void>
} & AdapterInternals

const endingsOf = (payload: Payload): Map<string, Ending> => {
  let endings = endingsByPayload.get(payload)
  if (!endings) {
    endings = new Map()
    endingsByPayload.set(payload, endings)
  }
  return endings
}

const takeCallbacks = (payload: Payload, key: string): Callback[] => {
  const pending = callbacksByPayload.get(payload)
  const callbacks = pending?.get(key) ?? []
  pending?.delete(key)
  return callbacks
}

/**
 * Tells the callbacks of a transaction that did not commit that they will never run. A
 * handler that throws must not hide the rollback or the commit error it is called for, so
 * its error is only logged.
 *
 * The list is walked by index because a handler may register more work for the same
 * transaction, which is added to the list and dropped in its turn.
 */
const dropCallbacks = (payload: Payload, callbacks: Callback[]): void => {
  for (let index = 0; index < callbacks.length; index += 1) {
    try {
      callbacks[index].onDropped?.()
    } catch (error) {
      payload.logger.error(
        { error: describeError(error) },
        'Could not report that work deferred until after a database transaction was dropped',
      )
    }
  }
}

/**
 * Runs deferred callbacks one after another. The transaction has ended by now, so a
 * failing callback is logged instead of thrown: it must not make the operation that
 * owned the transaction look failed.
 *
 * The list is walked by index because a callback may register more work for the same
 * transaction, which is added to the list and run in its turn.
 */
const runCallbacks = async (payload: Payload, callbacks: Callback[]): Promise<void> => {
  for (let index = 0; index < callbacks.length; index += 1) {
    try {
      await callbacks[index].run()
    } catch (error) {
      payload.logger.error(
        { error: describeError(error) },
        'Work deferred until after a database transaction committed has failed',
      )
    }
  }
}

/**
 * How often transactions with deferred work are checked for having ended unseen. Not part
 * of the package's entry point; exported for this package's own tests.
 *
 * @internal
 */
export const UNOBSERVED_END_CHECK_INTERVAL_MS = 2000

// One periodic check per Payload instance, shared between the copies of the library in
// the process like the callbacks it looks after.
const watchersByPayload = getSharedState(
  'afterCommitWatchers',
  () => new WeakMap<Payload, ReturnType<typeof setInterval>>(),
)

/**
 * Makes sure deferred work is not lost when its transaction ends without the wrapped
 * `commitTransaction` or `rollbackTransaction` being called, for example because host
 * code kept a reference to the adapter's original method, or ended the transaction on the
 * database client directly.
 *
 * While work is pending, the adapter's registry of open transactions is checked every
 * `UNOBSERVED_END_CHECK_INTERVAL_MS`. A transaction that has left the registry while its
 * callbacks are still pending has ended unseen. Whether it was committed or rolled back
 * can no longer be told. The callbacks are run, with a warning: follow-up work that goes
 * missing without a trace is worse than work that runs for a change that was rolled back,
 * where it typically fails on the missing document and says so.
 *
 * A transaction one of the wrapped methods is busy ending is left alone, whatever the
 * registry says: the adapter may take it out of the registry before the database has
 * answered. Work can also not get here by being registered late, because `runAfterCommit`
 * only accepts it for a transaction that is open.
 *
 * Adapters without such a registry get no check; for them deferral relies on Payload
 * ending every transaction through the adapter's methods, which it does.
 */
const watchForUnobservedEnd = (payload: Payload): void => {
  const db = payload.db as unknown as TransactionalAdapter
  if (watchersByPayload.has(payload) || !hasSessionRegistry(db)) {
    return
  }
  const timer = setInterval(() => {
    const pending = callbacksByPayload.get(payload)
    if (!pending || pending.size === 0) {
      clearInterval(timer)
      watchersByPayload.delete(payload)
      return
    }
    for (const id of [...pending.keys()]) {
      // Only absence counts. A MongoDB session that is still registered but no longer in
      // a transaction was aborted by the server, and Payload is about to roll it back
      // through the wrapped method.
      if (db.sessions?.[id] || endingsOf(payload).has(id)) {
        continue
      }
      const callbacks = takeCallbacks(payload, id)
      payload.logger.warn(
        { transactionID: id },
        'A database transaction with deferred work ended without a commit or rollback through the database adapter; running the deferred work now',
      )
      void runCallbacks(payload, callbacks)
    }
  }, UNOBSERVED_END_CHECK_INTERVAL_MS)
  // The check must not keep the process alive on its own.
  timer.unref?.()
  watchersByPayload.set(payload, timer)
}

/**
 * Whether a transaction on a Drizzle adapter can still run a statement, checked right
 * before its commit when work is waiting for it.
 *
 * It cannot when a statement in it failed and the failure was caught (Postgres then
 * answers the COMMIT with a rollback and no error, so the adapter's commit resolves), or
 * when its connection is gone (Payload's Drizzle adapters before 3.95.0 swallow the error
 * of the COMMIT, so their commit resolves as well). Either way nothing the transaction
 * wrote is stored, and work that waits for the commit must not run. The adapter reports
 * nothing in these cases, so the reason is logged here.
 *
 * Other adapters are not asked: MongoDB reports an aborted transaction through
 * `inTransaction()`, and its commit throws when it fails.
 */
const canStillRunStatements = async (
  payload: Payload,
  db: TransactionalAdapter,
  key: string,
): Promise<boolean> => {
  const session = db.sessions?.[key]?.db
  if (!session || !db.drizzle || typeof db.execute !== 'function') {
    return true
  }
  try {
    await db.execute({ db: session, drizzle: db.drizzle, raw: 'SELECT 1' })
    return true
  } catch (error) {
    payload.logger.error(
      { error: describeError(error), transactionID: key },
      'A database transaction with deferred work could not be committed: it could no longer run a statement, because an earlier statement in it failed or its connection was lost. Its changes are not stored and the deferred work is dropped',
    )
    return false
  }
}

const wrapAdapter = (payload: Payload): void => {
  const db = payload.db as unknown as TransactionalAdapter
  if (db[WRAPPED]) {
    return
  }
  const commit = db.commitTransaction
  const rollback = db.rollbackTransaction
  const endings = endingsOf(payload)

  /**
   * Ends a transaction with the adapter's own method and then runs or drops its callbacks.
   * `end` resolves to whether the transaction was committed; when it throws, it was not.
   */
  const endTransaction = async (key: string, end: () => Promise<boolean>): Promise<void> => {
    const ending: Ending = { callbacks: [] }
    endings.set(key, ending)
    try {
      let committed = false
      try {
        committed = await end()
      } finally {
        // Taken after the adapter's method has returned, so that work registered while
        // the database was still answering shares the fate of the rest.
        ending.callbacks = takeCallbacks(payload, key)
        ending.outcome = committed ? 'committed' : 'dropped'
        if (!committed) {
          dropCallbacks(payload, ending.callbacks)
        }
      }
      if (ending.outcome === 'committed') {
        await runCallbacks(payload, ending.callbacks)
      }
    } finally {
      endings.delete(key)
    }
  }

  db.commitTransaction = async function (incomingID) {
    const id = incomingID instanceof Promise ? await incomingID : incomingID
    const key = String(id)
    // A second call for a transaction that is already being ended has nothing to add; the
    // adapter's method returns quietly for a transaction it no longer holds.
    if (endings.has(key)) {
      return await commit.call(this, id)
    }
    await endTransaction(key, async () => {
      // Both built-in adapters return quietly from a commit of a transaction they no
      // longer hold, or (MongoDB) that the server has aborted. That is not a commit.
      const wasOpen = isOpenTransaction(db, key)
      const hasWork = Boolean(callbacksByPayload.get(payload)?.has(key))
      const couldCommit = wasOpen && hasWork ? await canStillRunStatements(payload, db, key) : true
      await commit.call(this, id)
      return wasOpen && couldCommit
    })
  }

  db.rollbackTransaction = async function (incomingID) {
    const id = incomingID instanceof Promise ? await incomingID : incomingID
    const key = String(id)
    if (endings.has(key)) {
      return await rollback.call(this, id)
    }
    await endTransaction(key, async () => {
      await rollback.call(this, id)
      return false
    })
  }

  Object.defineProperty(db, WRAPPED, { enumerable: false, value: true })
}

/**
 * Registers `run` to run after transaction `transactionID` has committed. It never runs
 * when the transaction is rolled back or its commit fails; `onDropped` is called then
 * instead.
 *
 * The transaction must be open: take the id from `getTransactionID` and register without
 * awaiting anything in between. For any other id `TransactionNotOpenError` is thrown and
 * nothing is registered, because a transaction that has ended will not be committed
 * again and how it ended is no longer known.
 *
 * The one exception is work registered from inside a callback of the same transaction,
 * where the outcome is known: from inside `run`, the new work runs after the work
 * registered before it and before `commitTransaction` returns; from inside `onDropped`,
 * its own `onDropped` is called at once.
 */
export const runAfterCommit = (
  payload: Payload,
  transactionID: TransactionID,
  run: () => Promise<void>,
  onDropped?: () => void,
): void => {
  requirePayload(payload, 'runAfterCommit')
  const callback: Callback = { onDropped, run }
  const key = String(transactionID)
  const ending = endingsOf(payload).get(key)
  if (ending?.outcome) {
    // Its callbacks are being run or dropped right now; the loop doing that picks up
    // what is added to the list.
    ending.callbacks.push(callback)
    return
  }
  // A transaction whose commit or rollback is under way may already have left the
  // adapter's registry, and still counts: its outcome is decided when that call returns.
  if (!ending && !isOpenTransaction(adapterInternals(payload), key)) {
    throw new TransactionNotOpenError(transactionID)
  }

  wrapAdapter(payload)
  let pending = callbacksByPayload.get(payload)
  if (!pending) {
    pending = new Map()
    callbacksByPayload.set(payload, pending)
  }
  const callbacks = pending.get(key)
  if (callbacks) {
    callbacks.push(callback)
  } else {
    pending.set(key, [callback])
  }
  watchForUnobservedEnd(payload)
}

/**
 * A view of `req` that is not part of any transaction, for work that must
 * not share one with the rest of the request: work that starts after the
 * request's transaction has ended, or one of several pieces of work that run
 * at the same time (a transaction serves one statement at a time, and MongoDB
 * rejects concurrent use of one). Operations given this view open and commit
 * transactions of their own.
 *
 * The view also has a data loader of its own. Payload's data loader (which
 * populates relationships) belongs to one request and, for every document it
 * loads, writes the transaction of whoever asked onto that request. Sharing
 * the original request's loader would put this view's transactions on the
 * original request, and views used at the same time would overwrite each
 * other's transaction while a read is under way.
 *
 * Everything else (user, locale, context, payload) is read from, and written
 * to, the original request.
 */
export const withoutTransaction = (req: PayloadRequest): PayloadRequest => {
  const isolated = isolateObjectProperty(req, ['transactionID', 'payloadDataLoader'])
  delete isolated.transactionID
  isolated.payloadDataLoader = getDataLoader(isolated)
  return isolated
}

/** What `deferUntilCommitted` did with the work it was given. */
export type Deferral<T> =
  /**
   * The work is registered and waits for the commit. `completion`:
   * - resolves to what the work returned, after the commit;
   * - resolves to `null` when the transaction was rolled back or its commit failed, in
   *   which case the work never ran;
   * - rejects with the error the work threw.
   */
  | { completion: Promise<null | T>; status: 'deferred' }
  /**
   * The request is in no transaction and never was (a database without transactions, or
   * no request at all). There is nothing to wait for: the work was not called and the
   * caller runs it itself.
   */
  | { status: 'no-transaction' }
  /**
   * The request carries the id of a transaction the adapter no longer holds as open: it
   * has ended. Whether it was committed or rolled back can no longer be told, so the work
   * was not called, and must not be run on the assumption that the request's changes are
   * stored.
   */
  | { status: 'transaction-ended' }

/**
 * Postpones `work` until the transaction `req` is part of has committed, for callers that
 * hand the outcome back to their own caller. The returned `status` tells what happened;
 * see `Deferral`. Only `'no-transaction'` means the caller should run the work itself:
 *
 *     const deferral = await deferUntilCommitted(payload, req, work)
 *     if (deferral.status === 'no-transaction') {
 *       await work(req)
 *     }
 *
 * Deferred work gets a request without the transaction (see `withoutTransaction`).
 */
export const deferUntilCommitted = async <T>(
  payload: Payload,
  req: PayloadRequest | undefined,
  work: (req: PayloadRequest) => Promise<T>,
): Promise<Deferral<T>> => {
  requirePayload(payload, 'deferUntilCommitted')
  const transaction = await inspectTransaction(payload, req)
  if (!req || transaction.state === 'none') {
    return { status: 'no-transaction' }
  }

  let resolve!: (value: null | T) => void
  let reject!: (reason: unknown) => void
  const completion = new Promise<null | T>((res, rej) => {
    resolve = res
    reject = rej
  })
  // A caller is free to ignore `completion`. Without a handler of its own a rejection
  // would count as unhandled and end the Node.js process; callers that do await
  // `completion` still receive the rejection.
  completion.catch(() => {})

  try {
    runAfterCommit(
      payload,
      transaction.id,
      async () => {
        try {
          resolve(await work(withoutTransaction(req)))
        } catch (error) {
          reject(error)
          // Rethrown so the commit wrapper logs it like any failed callback.
          throw error
        }
      },
      () => resolve(null),
    )
  } catch (error) {
    // `runAfterCommit` decides what still counts as open, so that the two agree.
    if (error instanceof TransactionNotOpenError) {
      return { status: 'transaction-ended' }
    }
    throw error
  }

  return { completion, status: 'deferred' }
}
