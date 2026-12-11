import type { DatabaseAdapterObj } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { postgresAdapter } from '@payloadcms/db-postgres'
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { createHash } from 'crypto'
import { mkdtempSync, rmSync } from 'fs'
import os from 'os'
import path from 'path'

import {
  DATABASE_URI_ENV,
  namesReplicaSet,
  TEST_RUN_PREFIX_ENV,
  TEST_SQLITE_DIRECTORY_ENV,
  testAdapterName,
} from './environment.js'

export interface TestDatabaseAdapterArgs {
  /** Options merged over the ones this function gives `mongooseAdapter`. */
  mongodb?: Partial<Parameters<typeof mongooseAdapter>[0]>
  /**
   * Tells this Payload config's database apart from the others of the same test file.
   * Configs with different collections must not share a name: Payload creates its tables
   * and indexes on start, and two schemas in one database overwrite each other.
   */
  name: string
  /** Options merged over the ones this function gives `postgresAdapter`. */
  postgres?: Partial<Parameters<typeof postgresAdapter>[0]>
  /** Options merged over the ones this function gives `sqliteAdapter`. */
  sqlite?: Partial<Parameters<typeof sqliteAdapter>[0]>
  /**
   * Whether Payload runs its operations in database transactions.
   * - not set: each adapter's own default, which is on for Postgres and MongoDB and off
   *   for SQLite;
   * - `true`: also on for SQLite;
   * - `false`: off for every adapter, which is how Payload behaves on SQLite by default and
   *   on a MongoDB server that is not a replica set.
   */
  transactions?: boolean
}

/**
 * Whether a Payload instance built with `testDatabaseAdapter` and these options is
 * expected to run its operations in transactions. Use it to choose between assertions
 * that differ with and without them. `expectTransactions` checks a running instance
 * against it.
 */
export const testUsesTransactions = ({
  transactions,
}: Pick<TestDatabaseAdapterArgs, 'transactions'> = {}): boolean =>
  transactions ?? testAdapterName() !== 'sqlite'

let fallbackSqliteDirectory: string | undefined

/**
 * The directory of this run's SQLite files: the one the global setup made, or, when no
 * global setup ran, a temporary directory of this process that is removed when it exits.
 * Either way the developer's own database files are never touched and every run starts
 * empty.
 */
const sqliteDirectory = (): string => {
  const fromSetup = process.env[TEST_SQLITE_DIRECTORY_ENV]
  if (fromSetup) {
    return fromSetup
  }
  if (!fallbackSqliteDirectory) {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'payload-tx-test-'))
    process.on('exit', () => rmSync(directory, { force: true, recursive: true }))
    fallbackSqliteDirectory = directory
  }
  return fallbackSqliteDirectory
}

/**
 * The name of the database of one Payload config in one test worker. It combines the
 * run's prefix with a hash of the process id, Vitest's worker id and `name`: test files
 * run in parallel in separate workers and often use the same config name, and each must
 * get a database of its own. The hash keeps the name short (Postgres cuts identifiers
 * off at 63 bytes, MongoDB refuses long database names) and free of special characters.
 */
const databaseName = (name: string): string => {
  const prefix = process.env[TEST_RUN_PREFIX_ENV] || 'ptx_local'
  const worker = `${process.pid}:${process.env.VITEST_WORKER_ID ?? ''}:${name}`
  return `${prefix}_${createHash('sha1').update(worker).digest('hex').slice(0, 16)}`
}

/** `uri` with its database replaced by `name`; options in the query string are kept. */
const withDatabaseName = (uri: string, name: string): string => {
  const target = new URL(uri)
  target.pathname = `/${name}`
  return target.toString()
}

const requireServerUri = (adapter: string): string => {
  const uri = process.env[DATABASE_URI_ENV]
  if (!uri || !process.env[TEST_RUN_PREFIX_ENV]) {
    throw new Error(
      `Tests on ${adapter} need the global setup of @xtr-dev/payload-tx/testing to have run: register it in the Vitest config's \`globalSetup\`. It prepares the server named by ${DATABASE_URI_ENV} and hands the test workers a prefix for their database names.`,
    )
  }
  return uri
}

/**
 * The database adapter for a test Payload config, on the database `DATABASE_ADAPTER`
 * selects. Every config gets an empty database of its own:
 *
 * - SQLite: a file in the run's temporary directory.
 * - Postgres: a database on the server of `DATABASE_URI`, created by Payload when it
 *   connects and dropped by the global setup's teardown.
 * - MongoDB: a database on the replica set of `DATABASE_URI`. Collections and indexes
 *   are created while connecting (`ensureIndexes`), because MongoDB otherwise builds them
 *   in the background and aborts a transaction that touches a collection still being
 *   created.
 *
 * The same name, in the same test worker, gives the same database again, so an instance
 * can be shut down and started again on its data.
 */
export const testDatabaseAdapter = ({
  name,
  mongodb,
  postgres,
  sqlite,
  transactions,
}: TestDatabaseAdapterArgs): DatabaseAdapterObj => {
  const adapter = testAdapterName()

  // Payload's Drizzle adapters remember the schema they last pushed in this process and
  // skip the push when the next instance has the same one. Each test instance has a new,
  // empty database, so the push must happen every time.
  process.env.PAYLOAD_FORCE_DRIZZLE_PUSH = 'true'

  if (adapter === 'postgres') {
    const serverUri = requireServerUri('Postgres')
    return postgresAdapter({
      ...(transactions === false ? { transactionOptions: false as const } : {}),
      ...postgres,
      pool: {
        connectionString: withDatabaseName(serverUri, databaseName(name)),
        // Guards against a write on another connection than the one holding a lock it
        // needs (a nested Local API call without `req`, a raw statement sent outside the
        // request's transaction). The transaction waits for the code that sent the write
        // and the write waits for the transaction, and Postgres does not see that as a
        // deadlock because only one of the two waits inside the database. With a lock
        // timeout the write fails after a few seconds and the test reports the cause,
        // instead of timing out with two connections left stuck.
        options: '-c lock_timeout=5000',
        ...postgres?.pool,
      },
    })
  }

  if (adapter === 'mongodb') {
    const serverUri = requireServerUri('MongoDB')
    if (transactions !== false && !namesReplicaSet(serverUri)) {
      throw new Error(
        `${DATABASE_URI_ENV} must name the replica set (for example ?replicaSet=rs0): without it Payload's MongoDB adapter runs without transactions`,
      )
    }
    return mongooseAdapter({
      ensureIndexes: true,
      ...(transactions === false ? { transactionOptions: false as const } : {}),
      ...mongodb,
      url: withDatabaseName(serverUri, databaseName(name)),
    })
  }

  return sqliteAdapter({
    // The SQLite adapter only uses transactions when it is given options for them.
    ...(transactions ? { transactionOptions: {} } : {}),
    ...sqlite,
    client: {
      url: `file:${path.join(sqliteDirectory(), `${databaseName(name)}.db`)}`,
      ...sqlite?.client,
    },
  })
}
