import type { Payload, PayloadRequest } from 'payload'

import type { AdapterInternals } from './adapter.js'

import { adapterInternals, hasSessionRegistry, isMongooseAdapter } from './adapter.js'

/** The id Payload's database adapters give a transaction. */
export type TransactionID = number | string

/**
 * Anything that can carry a transaction the way a `PayloadRequest` does. Payload's Local
 * API accepts a partial request such as `{ transactionID }`, so the helpers do too.
 */
export type TransactionCarrier = Partial<Pick<PayloadRequest, 'transactionID'>>

/**
 * What a request's `transactionID` stands for:
 * - `open`: a transaction the adapter holds as open;
 * - `ended`: an id, but of a transaction the adapter no longer holds. It was committed or
 *   rolled back, and which of the two can no longer be told;
 * - `none`: no id at all, so the request never was in a transaction.
 */
export type TransactionState =
  { id: TransactionID; state: 'ended' } | { id: TransactionID; state: 'open' } | { state: 'none' }

/**
 * Fails early, and with the cause, when a helper is called without the Payload instance
 * as its first argument. Without this check such a call fails later on `undefined`, or,
 * worse, skips the lookup in the adapter that tells an open transaction from an ended one.
 */
export const requirePayload = (payload: Payload, helper: string): void => {
  if (!payload || typeof payload !== 'object' || !('db' in payload) || !payload.db) {
    throw new TypeError(`${helper}: the first argument must be the Payload instance`)
  }
}

/**
 * Whether the adapter still holds transaction `id` as open, as far as that can be told.
 *
 * Both built-in adapters make `commitTransaction` return quietly for a transaction that is
 * gone (it was rolled back by a parallel operation on the same request). On MongoDB a
 * session can also still be registered while the server has already aborted its
 * transaction, which `inTransaction()` reports. An adapter without a `sessions` registry
 * is assumed to hold whatever id it is asked about.
 */
export const isOpenTransaction = (db: AdapterInternals, id: string): boolean => {
  if (!hasSessionRegistry(db)) {
    return true
  }
  const session = db.sessions?.[id]
  if (!session) {
    return false
  }
  return typeof session.inTransaction === 'function' ? session.inTransaction() : true
}

/**
 * Tells what the `transactionID` of `req` stands for; see `TransactionState`.
 *
 * `req.transactionID` alone does not answer that. Besides an id it can hold:
 * - a promise for the id, while Payload is still opening the transaction;
 * - a promise for `null`, on an adapter without transactions (SQLite by default, a MongoDB
 *   server that is not a replica set);
 * - an empty object, once that request has populated a relationship: Payload's data loader
 *   writes `req.transactionID` back from a JSON cache key, and a promise does not survive
 *   that round trip;
 * - the id of a transaction that has already ended, on a request that outlived it.
 *
 * So only a string or number counts as an id, and it counts as open only when the adapter
 * still holds that transaction. An adapter that keeps no registry of open transactions is
 * taken at its word.
 */
export const inspectTransaction = async (
  payload: Payload,
  req: null | TransactionCarrier | undefined,
): Promise<TransactionState> => {
  if (!req) {
    return { state: 'none' }
  }
  let id: unknown
  try {
    id = req.transactionID instanceof Promise ? await req.transactionID : req.transactionID
  } catch {
    // Opening the transaction failed, so there is none; the operation that asked for it
    // reports the error.
    return { state: 'none' }
  }
  if (typeof id !== 'string' && typeof id !== 'number') {
    return { state: 'none' }
  }
  return {
    id,
    state: isOpenTransaction(adapterInternals(payload), String(id)) ? 'open' : 'ended',
  }
}

/**
 * The id of the open database transaction `req` is part of, or `undefined` when it is part
 * of none: `req` is missing, carries no transaction id (see `inspectTransaction` for what
 * else `req.transactionID` can hold), or carries the id of a transaction that has ended.
 *
 * `req` may be a full `PayloadRequest` or a partial one such as `{ transactionID }`. The
 * adapter that is asked whether the transaction is open is always the one of `payload`.
 */
export const getTransactionID = async (
  payload: Payload,
  req: null | TransactionCarrier | undefined,
): Promise<TransactionID | undefined> => {
  requirePayload(payload, 'getTransactionID')
  const transaction = await inspectTransaction(payload, req)
  return transaction.state === 'open' ? transaction.id : undefined
}

/**
 * Whether work done with `req` is part of an open database transaction, and is therefore
 * undone when that transaction is rolled back. See `getTransactionID` for what counts.
 */
export const hasActiveTransaction = async (
  payload: Payload,
  req: null | TransactionCarrier | undefined,
): Promise<boolean> => {
  requirePayload(payload, 'hasActiveTransaction')
  return (await inspectTransaction(payload, req)).state === 'open'
}

/**
 * The database handle of the transaction `req` is part of, for statements sent around
 * Payload's own operations that must still join that transaction:
 *
 * - on the Drizzle adapters (Postgres, SQLite), the Drizzle transaction;
 * - on the MongoDB adapter, the `ClientSession` to pass as `{ session }`.
 *
 * Returns `undefined` when `req` is part of no open transaction, or the adapter keeps no
 * registry of its transactions. The statement then runs on its own, outside a transaction.
 *
 * A statement that should have joined a transaction but did not is not harmless on
 * Postgres: it cannot see what the transaction wrote, and it waits on rows the
 * transaction has locked.
 */
export const getTransactionSession = async <TSession = unknown>(
  payload: Payload,
  req: null | TransactionCarrier | undefined,
): Promise<TSession | undefined> => {
  requirePayload(payload, 'getTransactionSession')
  const transaction = await inspectTransaction(payload, req)
  if (transaction.state !== 'open') {
    return undefined
  }
  const db = adapterInternals(payload)
  const entry = db.sessions?.[String(transaction.id)]
  if (!entry) {
    return undefined
  }
  return (isMongooseAdapter(db) ? entry : entry.db) as TSession | undefined
}
