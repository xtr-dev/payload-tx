/**
 * The environment variables that select the database a test run uses. One scheme for
 * every package that tests with this library, so the same CI job definition and the same
 * local commands work in each of them.
 */

/** Which database the tests run on: `sqlite` (the default), `postgres` or `mongodb`. */
export const DATABASE_ADAPTER_ENV = 'DATABASE_ADAPTER'

/**
 * Connection string of the database server.
 * - `postgres`: required. Only used to reach the server; the tests create databases of
 *   their own on it, so the user must be allowed to create databases.
 * - `mongodb`: optional. When set it must name the replica set (`?replicaSet=rs0`); when
 *   not set, an in-memory replica set is started with `mongodb-memory-server`.
 * - `sqlite`: not used.
 */
export const DATABASE_URI_ENV = 'DATABASE_URI'

/**
 * Set by the global setup for the test workers: the prefix of this run's database names.
 * It tells one run's databases from another's on a shared server, and is how the Postgres
 * teardown finds what to drop.
 */
export const TEST_RUN_PREFIX_ENV = 'PAYLOAD_TX_TEST_RUN_PREFIX'

/** Set by the global setup for the test workers: the directory of this run's SQLite files. */
export const TEST_SQLITE_DIRECTORY_ENV = 'PAYLOAD_TX_TEST_SQLITE_DIRECTORY'

export type TestAdapterName = 'mongodb' | 'postgres' | 'sqlite'

const ADAPTER_NAMES: readonly string[] = ['mongodb', 'postgres', 'sqlite']

/** The database the current test run uses, read from `DATABASE_ADAPTER`. */
export const testAdapterName = (): TestAdapterName => {
  const name = process.env[DATABASE_ADAPTER_ENV] || 'sqlite'
  if (!ADAPTER_NAMES.includes(name)) {
    throw new Error(`${DATABASE_ADAPTER_ENV} must be sqlite, postgres or mongodb, but is "${name}"`)
  }
  return name as TestAdapterName
}

/**
 * Whether a MongoDB connection string names a replica set. Payload's MongoDB adapter only
 * uses transactions when it does: without `replicaSet` in the URL the adapter turns them
 * off without a word, whatever the server supports, and tests of transactional behaviour
 * then pass without testing it.
 */
export const namesReplicaSet = (uri: string): boolean => {
  try {
    return Boolean(new URL(uri).searchParams.get('replicaSet'))
  } catch {
    return false
  }
}
