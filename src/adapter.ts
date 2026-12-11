import type { Payload } from 'payload'

/**
 * The parts of Payload's database adapters this library reads that are not in Payload's
 * public types. Every member is optional because none is guaranteed: a helper checks for
 * what it needs and reports clearly when it is missing, instead of failing on `undefined`.
 *
 * - `sessions` is kept by the Drizzle adapters (Postgres, SQLite) and by the Mongoose
 *   adapter. It maps the id of each open transaction to that transaction: an object with
 *   the Drizzle transaction in `db` on the Drizzle adapters, the MongoDB `ClientSession`
 *   itself on the Mongoose adapter.
 * - `drizzle`, `execute`, `schemaName`, `tableNameMap` and `tables` exist on the Drizzle
 *   adapters only.
 */
export interface AdapterInternals {
  /** The adapter's Drizzle database, used for statements outside a transaction. */
  drizzle?: unknown
  /** Runs raw SQL on `db` when given (a transaction), on `drizzle` otherwise. */
  execute?: (args: { db?: unknown; drizzle?: unknown; raw: string }) => Promise<unknown>
  /** `'mongoose'` on the MongoDB adapter, `'postgres'` or `'sqlite'` on the Drizzle ones. */
  name?: string
  /** The Postgres schema the tables live in, when it is not the default one. */
  schemaName?: string
  sessions?: Record<string, OpenTransaction | undefined>
  /** Maps a table's default name (snake-cased slug) to its actual name, which `dbName` can change. */
  tableNameMap?: Map<string, string>
  /** Drizzle table definitions by actual table name; each maps a field path to its column. */
  tables?: Record<string, Record<string, unknown> | undefined>
}

/** One entry of the adapter's `sessions` registry. */
export interface OpenTransaction {
  /** The Drizzle transaction (Drizzle adapters only). */
  db?: unknown
  /** Tells whether a MongoDB session is still in a transaction (Mongoose adapter only). */
  inTransaction?: () => boolean
}

export const adapterInternals = (payload: Payload): AdapterInternals =>
  payload.db as unknown as AdapterInternals

/** Whether the adapter is Payload's MongoDB adapter. */
export const isMongooseAdapter = (db: AdapterInternals): boolean => db.name === 'mongoose'

/**
 * Whether the adapter keeps a registry of open transactions that can be consulted. An
 * adapter without one (a third-party adapter, or a future Payload that stores transactions
 * differently) cannot be asked whether a transaction is open.
 */
export const hasSessionRegistry = (db: AdapterInternals): boolean =>
  Boolean(db.sessions) && typeof db.sessions === 'object'

/** The SQL dialects of Payload's Drizzle adapters. */
export type SqlDialect = 'postgres' | 'sqlite'

/**
 * Which SQL dialect the adapter's database speaks, or `undefined` when it is not one of
 * Payload's Drizzle adapters. The Postgres adapters (node-postgres, Vercel Postgres) all
 * call themselves `postgres` and the SQLite ones (libSQL, D1) `sqlite`.
 */
export const sqlDialect = (db: AdapterInternals): SqlDialect | undefined =>
  db.name === 'postgres' || db.name === 'sqlite' ? db.name : undefined
