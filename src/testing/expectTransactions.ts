import type { Payload } from 'payload'

import type { TestDatabaseAdapterArgs } from './databaseAdapter.js'

import { adapterInternals } from '../adapter.js'
import { testUsesTransactions } from './databaseAdapter.js'

/**
 * Throws unless `payload` really runs with database transactions when the test setup says
 * it should (see `testUsesTransactions`), and really runs without them when it says it
 * should not.
 *
 * Payload's adapters fall back to running without transactions silently: the MongoDB
 * adapter when the connection string does not name a replica set, the SQLite adapter by
 * default. A suite written to test rollbacks and commit ordering keeps passing then,
 * because without a transaction there is nothing to get wrong. Calling this from one test
 * of each suite turns that silent fallback into a failure.
 *
 * It opens a transaction and rolls it back, and checks that the adapter lists it among
 * its open transactions while it is open.
 */
export const expectTransactions = async (
  payload: Payload,
  options: Pick<TestDatabaseAdapterArgs, 'transactions'> = {},
): Promise<void> => {
  const expected = testUsesTransactions(options)
  const id = await payload.db.beginTransaction()
  const opened = typeof id === 'string' || typeof id === 'number'
  const registered = opened && Boolean(adapterInternals(payload).sessions?.[String(id)])
  if (opened) {
    await payload.db.rollbackTransaction(id)
  }

  if (expected && !opened) {
    throw new Error(
      `Expected database adapter "${payload.db.name}" to use transactions, but beginTransaction returned ${String(id)}. On MongoDB the connection string must name the replica set (?replicaSet=rs0) and the server must be one.`,
    )
  }
  if (expected && !registered) {
    throw new Error(
      `Database adapter "${payload.db.name}" opened transaction ${String(id)} but does not list it in \`payload.db.sessions\`, which the transaction helpers rely on`,
    )
  }
  if (!expected && opened) {
    throw new Error(
      `Expected database adapter "${payload.db.name}" to run without transactions, but beginTransaction opened one`,
    )
  }
}
