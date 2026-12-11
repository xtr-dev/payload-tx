import type { Payload, PayloadRequest } from 'payload'

import type { AdapterInternals } from './adapter.js'

import { adapterInternals, hasSessionRegistry, isMongooseAdapter } from './adapter.js'

/** The id Payload's database adapters give a transaction. */
export type TransactionID = number | string

/**
 * Anything that can carry a transaction the way a `PayloadRequest` does. Payload's Local
 * API accepts a partial request such as `{ transactionID }`, so the helpers do too.
 */
export type TransactionCarrier = Partial<Pick<PayloadRequest, 'payload' | 'transactionID'>>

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
 * The id of the open database transaction `req` is part of, or `undefined` when it is part
 * of none.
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
 * So only a string or number counts as an id, and only when the adapter still holds that
 * transaction as open. An adapter that keeps no registry of open transactions is taken at
 * its word.
 *
 * The adapter is found through `req.payload`. Pass `payload` for a partial request that
 * has none (`{ transactionID }`); without either, the id cannot be checked against the
 * adapter and is returned as it is.
 */
export const getTransactionID = async (
  req: null | TransactionCarrier | undefined,
  payload?: Payload,
): Promise<TransactionID | undefined> => {
  if (!req) {
    return undefined
  }
  let id: unknown
  try {
    id = req.transactionID instanceof Promise ? await req.transactionID : req.transactionID
  } catch {
    // Opening the transaction failed, so there is none; the operation that asked for it
    // reports the error.
    return undefined
  }
  if (typeof id !== 'string' && typeof id !== 'number') {
    return undefined
  }
  const instance = payload ?? req.payload
  if (instance?.db && !isOpenTransaction(adapterInternals(instance), String(id))) {
    return undefined
  }
  return id
}

/**
 * Whether work done with `req` is part of an open database transaction, and is therefore
 * undone when that transaction is rolled back. See `getTransactionID` for what counts.
 */
export const hasActiveTransaction = async (
  req: null | TransactionCarrier | undefined,
  payload?: Payload,
): Promise<boolean> => (await getTransactionID(req, payload)) !== undefined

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
  const id = await getTransactionID(req, payload)
  if (id === undefined) {
    return undefined
  }
  const db = adapterInternals(payload)
  const entry = db.sessions?.[String(id)]
  if (!entry) {
    return undefined
  }
  return (isMongooseAdapter(db) ? entry : entry.db) as TSession | undefined
}
