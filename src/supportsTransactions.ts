import type { Payload } from 'payload'

import { adapterInternals, isMongooseAdapter } from './adapter.js'
import { getSharedState } from './sharedState.js'
import { requirePayload } from './transaction.js'

/**
 * Name of the environment variable with which a host application turns the startup
 * warning of `warnIfNoTransactions` off. An environment variable, and not an option of
 * the call, because the host does not make the call: plugins do, and one switch in the
 * host's environment covers all of them without every plugin growing an option of its own.
 */
const SILENCE_NO_TRANSACTIONS_WARNING_ENV = 'PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING'

// The answer per Payload instance, shared between the copies of the library in the process
// (see sharedState.ts). The promise is stored, not its result, so callers that ask while
// the first check is still under way wait for that one instead of each opening a
// transaction: on SQLite with transactions a second one would wait for the database's
// single write lock.
const detectionByPayload = getSharedState(
  'transactionSupport',
  () => new WeakMap<Payload, Promise<boolean>>(),
)

// Per Payload instance: the plugins that asked for the warning, and whether it has been
// logged. Shared between the copies of the library, because two plugins that each bundle
// their own copy must still produce one warning between them.
const warningByPayload = getSharedState(
  'noTransactionsWarning',
  () => new WeakMap<Payload, { logged: boolean; plugins: Set<string> }>(),
)

const detect = async (payload: Payload): Promise<boolean> => {
  const id = await payload.db.beginTransaction()
  // Adapters without transactions resolve with `null`; only a string or number is the id
  // of a transaction that was really opened.
  if (typeof id !== 'string' && typeof id !== 'number') {
    return false
  }
  await payload.db.rollbackTransaction(id)
  return true
}

/**
 * Whether the database of `payload` runs Payload's operations in transactions, so that
 * several writes made with one request are stored together or not at all.
 *
 * The adapter's name and options do not answer that: the MongoDB adapter turns
 * transactions off by itself when the connection string names no replica set, and any
 * adapter can be configured without them. So the adapter is asked to open a transaction.
 * One that returns an id has transactions; the transaction is rolled back at once, having
 * sent no statement of its own, so nothing is written and nothing stays open.
 *
 * The answer cannot change while the instance lives, so it is found once per Payload
 * instance and remembered, also between the copies of the library in a process. A check
 * that fails (the database cannot be reached) rejects with the adapter's error and is not
 * remembered.
 *
 * Call it once the instance is connected, for example from `onInit`.
 */
export const supportsTransactions = async (payload: Payload): Promise<boolean> => {
  requirePayload(payload, 'supportsTransactions')
  let detection = detectionByPayload.get(payload)
  if (!detection) {
    const started = detect(payload)
    detection = started
    detectionByPayload.set(payload, started)
    // A failed check says nothing about the database, so the next caller checks again.
    started.catch(() => {
      if (detectionByPayload.get(payload) === started) {
        detectionByPayload.delete(payload)
      }
    })
  }
  return await detection
}

/**
 * Whether the MongoDB connection of `payload` names a replica set. When it does and the
 * adapter still has no transactions, they were turned off in the adapter's options, and
 * advice to set up a replica set would be wrong. Anything unexpected counts as "does not
 * name one", the usual reason by far for MongoDB to run without transactions.
 */
const namesMongoReplicaSet = (payload: Payload): boolean => {
  try {
    const db = payload.db as unknown as {
      connection?: { getClient?: () => { options?: { replicaSet?: unknown } } | undefined }
    }
    return Boolean(db.connection?.getClient?.()?.options?.replicaSet)
  } catch {
    return false
  }
}

/** What running without transactions means on the database of `payload`. */
const describeConsequence = (payload: Payload): string => {
  const db = adapterInternals(payload)
  if (isMongooseAdapter(db) && !namesMongoReplicaSet(payload)) {
    return 'MongoDB is running without transactions, so writes spanning several documents are not atomic. Running MongoDB as a replica set (a single node is enough) with `replicaSet` in the connection URL enables transactions.'
  }
  if (db.name === 'sqlite') {
    // Deliberately without a way to turn transactions on: Payload advises against them on
    // SQLite, where concurrent writes then fail on the database's single write lock.
    return 'Writes spanning several documents are not atomic on this database (SQLite).'
  }
  const adapter = typeof db.name === 'string' && db.name ? ` "${db.name}"` : ''
  return `The database adapter${adapter} is running without transactions, so writes spanning several documents are not atomic on this database.`
}

const isSilenced = (): boolean => {
  // `process` does not exist on every runtime Payload runs on.
  const value =
    typeof process === 'undefined' ? undefined : process.env?.[SILENCE_NO_TRANSACTIONS_WARNING_ENV]
  return value === 'true' || value === '1'
}

export interface WarnIfNoTransactionsOptions {
  /**
   * The package name of the plugin that calls, for example `@xtr-dev/payload-billing`. It
   * is named in the warning, so the host can tell which of its plugins the warning is
   * about.
   */
  plugin: string
}

/**
 * Checks whether the database of `payload` has transactions (see `supportsTransactions`)
 * and logs a warning with `payload.logger.warn` when it has none. Resolves with whether it
 * has them, so the caller can use the answer as well.
 *
 * For a plugin whose operations write several documents and rely on a transaction to
 * store them together. Without one, a failure halfway leaves the earlier writes in place,
 * and Payload's adapters fall back to that silently. Call it once while the plugin
 * initialises, for example from its `onInit`.
 *
 * A Payload instance gets the warning once per process, however many plugins ask and
 * however many copies of this library they bring. It names the plugins that had asked by
 * the time it was logged: all that asked while the database was being checked, and
 * otherwise the first. A host that has decided to run without transactions turns the
 * warning off by setting the environment variable `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING`
 * to `true`.
 *
 * Rejects when the check itself fails, with the adapter's error; see `supportsTransactions`.
 */
export const warnIfNoTransactions = async (
  payload: Payload,
  options: WarnIfNoTransactionsOptions,
): Promise<boolean> => {
  requirePayload(payload, 'warnIfNoTransactions')
  const plugin = options?.plugin
  if (typeof plugin !== 'string' || !plugin.trim()) {
    throw new TypeError(
      'warnIfNoTransactions: `plugin` must be the name of the calling plugin, which the warning shows',
    )
  }

  let warning = warningByPayload.get(payload)
  if (!warning) {
    warning = { logged: false, plugins: new Set() }
    warningByPayload.set(payload, warning)
  }
  // Recorded before the check is awaited, so the warning also names the plugins that ask
  // while it is under way.
  warning.plugins.add(plugin.trim())

  const supported = await supportsTransactions(payload)
  if (supported || warning.logged || isSilenced()) {
    return supported
  }
  warning.logged = true
  payload.logger.warn(
    `${describeConsequence(payload)} Reported for: ${[...warning.plugins].join(', ')}. Set ${SILENCE_NO_TRANSACTIONS_WARNING_ENV}=true to silence this warning.`,
  )
  return supported
}
