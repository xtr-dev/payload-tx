import type { Payload, PayloadRequest } from 'payload'

import { getDataLoader, isolateObjectProperty } from 'payload'

import type { AdapterInternals } from './adapter.js'
import type { TransactionID } from './transaction.js'

import { hasSessionRegistry } from './adapter.js'
import { describeError } from './describeError.js'
import { getSharedState } from './sharedState.js'
import { getTransactionID, isOpenTransaction } from './transaction.js'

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
 * Deferred work depends on that commit or rollback being seen, so two things keep it from
 * getting lost:
 * - `getTransactionID` only reports a transaction the adapter itself holds as open. A
 *   request can carry a `transactionID` that is no transaction at all (see there), and
 *   work deferred for it would wait forever.
 * - a transaction that leaves the adapter's registry without passing through the wrapped
 *   methods is noticed by a periodic check, which then runs the work (see
 *   `watchForUnobservedEnd`).
 */

type Callback = {
  /** Called instead of `run` when the transaction did not commit. */
  onDropped?: () => void
  run: () => Promise<void>
}

// Shared between all copies of the library in the process (see sharedState.ts): the
// adapter is wrapped once per Payload instance, and the wrapper must find callbacks
// registered by whichever copy ran the hook.
const callbacksByPayload = getSharedState(
  'afterCommitCallbacks',
  () => new WeakMap<Payload, Map<string, Callback[]>>(),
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

const takeCallbacks = (payload: Payload, id: unknown): Callback[] => {
  const pending = callbacksByPayload.get(payload)
  const key = String(id)
  const callbacks = pending?.get(key) ?? []
  pending?.delete(key)
  return callbacks
}

/**
 * Tells the callbacks of a transaction that did not commit that they will
 * never run. A handler that throws must not hide the rollback or the commit
 * error it is called for, so its error is only logged.
 */
const dropCallbacks = (payload: Payload, callbacks: Callback[]): void => {
  for (const callback of callbacks) {
    try {
      callback.onDropped?.()
    } catch (error) {
      payload.logger.error(
        { error: describeError(error) },
        'Could not report that work deferred until after a database transaction was dropped',
      )
    }
  }
}

/**
 * Runs deferred callbacks one after another. The transaction has ended by
 * now, so a failing callback is logged instead of thrown: it must not make
 * the operation that owned the transaction look failed.
 */
const runCallbacks = async (payload: Payload, callbacks: Callback[]): Promise<void> => {
  for (const callback of callbacks) {
    try {
      await callback.run()
    } catch (error) {
      payload.logger.error(
        { error: describeError(error) },
        'Work deferred until after a database transaction committed has failed',
      )
    }
  }
}

/** How often transactions with deferred work are checked for having ended unseen. */
export const UNOBSERVED_END_CHECK_INTERVAL_MS = 2000

// One periodic check per Payload instance, shared between the copies of the library in
// the process like the callbacks it looks after.
const watchersByPayload = getSharedState(
  'afterCommitWatchers',
  () => new WeakMap<Payload, ReturnType<typeof setInterval>>(),
)

/**
 * Makes sure deferred work is not lost when its transaction ends without the
 * wrapped `commitTransaction` or `rollbackTransaction` being called, for
 * example because host code kept a reference to the adapter's original
 * method, or ended the transaction on the database client directly.
 *
 * While work is pending, the adapter's registry of open transactions is
 * checked every `UNOBSERVED_END_CHECK_INTERVAL_MS`. A transaction that has
 * left the registry while its callbacks are still pending has ended unseen.
 * Whether it was committed or rolled back can no longer be told. The
 * callbacks are run, with a warning: follow-up work that goes missing without
 * a trace is worse than work that runs for a change that was rolled back,
 * where it typically fails on the missing document and says so.
 * (The wrapped methods take the callbacks before they end the transaction, so
 * a transaction they handle is never mistaken for one that ended unseen.)
 *
 * Adapters without such a registry get no check; for them deferral relies on
 * Payload ending every transaction through the adapter's methods, which it
 * does.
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
      // Only absence counts. A MongoDB session that is still registered but
      // no longer in a transaction was aborted by the server, and Payload is
      // about to roll it back through the wrapped method.
      if (db.sessions?.[id]) {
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

const wrapAdapter = (payload: Payload): void => {
  const db = payload.db as unknown as TransactionalAdapter
  if (db[WRAPPED]) {
    return
  }
  const commit = db.commitTransaction
  const rollback = db.rollbackTransaction

  db.commitTransaction = async function (incomingID) {
    const id = incomingID instanceof Promise ? await incomingID : incomingID
    const callbacks = takeCallbacks(payload, id)
    const wasOpen = callbacks.length > 0 && isOpenTransaction(db, String(id))
    try {
      await commit.call(this, id)
    } catch (error) {
      // Nothing was committed, so the callbacks taken above never run.
      dropCallbacks(payload, callbacks)
      throw error
    }
    if (!wasOpen) {
      dropCallbacks(payload, callbacks)
      return
    }
    await runCallbacks(payload, callbacks)
  }

  db.rollbackTransaction = async function (incomingID) {
    const id = incomingID instanceof Promise ? await incomingID : incomingID
    const callbacks = takeCallbacks(payload, id)
    try {
      await rollback.call(this, id)
    } finally {
      dropCallbacks(payload, callbacks)
    }
  }

  Object.defineProperty(db, WRAPPED, { enumerable: false, value: true })
}

/**
 * Registers `run` to run after transaction `transactionID` has committed. It
 * never runs when the transaction is rolled back or its commit fails;
 * `onDropped` is called then instead.
 */
export const runAfterCommit = (
  payload: Payload,
  transactionID: TransactionID,
  run: () => Promise<void>,
  onDropped?: () => void,
): void => {
  const callback: Callback = { onDropped, run }
  wrapAdapter(payload)
  let pending = callbacksByPayload.get(payload)
  if (!pending) {
    pending = new Map()
    callbacksByPayload.set(payload, pending)
  }
  const key = String(transactionID)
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

/**
 * Postpones `work` until the transaction `req` is part of has committed, for
 * callers that hand the outcome back to their own caller.
 *
 * Returns `undefined`, without calling `work`, when `req` is missing or is
 * not part of a transaction: there is nothing to wait for and the caller runs
 * the work itself. Otherwise `work` is registered with `runAfterCommit` and
 * gets a request without the transaction (see `withoutTransaction`), and the
 * returned `completion`:
 * - resolves to what `work` returned, after the commit;
 * - resolves to `null` when the transaction was rolled back or its commit
 *   failed, in which case `work` never ran;
 * - rejects with the error `work` threw.
 *
 * The result is wrapped in an object because an async function cannot return
 * a promise without waiting for it.
 */
export const deferUntilCommitted = async <T>(
  payload: Payload,
  req: PayloadRequest | undefined,
  work: (req: PayloadRequest) => Promise<T>,
): Promise<{ completion: Promise<null | T> } | undefined> => {
  if (!req) {
    return undefined
  }
  const transactionID = await getTransactionID(req)
  if (transactionID === undefined) {
    return undefined
  }

  let resolve!: (value: null | T) => void
  let reject!: (reason: unknown) => void
  const completion = new Promise<null | T>((res, rej) => {
    resolve = res
    reject = rej
  })
  // A caller is free to ignore `completion`. Without a handler of its own a
  // rejection would count as unhandled and end the Node.js process; callers
  // that do await `completion` still receive the rejection.
  completion.catch(() => {})

  runAfterCommit(
    payload,
    transactionID,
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

  return { completion }
}
