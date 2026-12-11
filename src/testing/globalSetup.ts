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

/**
 * Drops every Postgres database whose name starts with `prefix`. The databases are
 * created by the test workers, one per Payload config, so the teardown finds them by
 * name instead of keeping a list.
 */
const dropPostgresDatabases = async (serverUri: string, prefix: string): Promise<void> => {
  // Imported here so that a SQLite or MongoDB run does not need the Postgres adapter.
  const { sql } = await import('@payloadcms/db-postgres')
  const { drizzle } = await import('@payloadcms/db-postgres/drizzle/node-postgres')
  const server = drizzle(serverUri)
  try {
    const { rows } = await server.execute<{ datname: string }>(
      sql`SELECT datname FROM pg_database WHERE starts_with(datname, ${prefix})`,
    )
    for (const { datname } of rows) {
      // DROP DATABASE takes no bound parameters; the name is quoted instead. FORCE closes
      // connections a test worker left open, which would otherwise block the drop.
      await server.execute(
        sql.raw(`DROP DATABASE IF EXISTS "${datname.replace(/"/g, '""')}" WITH (FORCE)`),
      )
    }
  } finally {
    // Typed as a pool or a single client depending on the Drizzle version; both have `end`.
    await (server.$client as unknown as { end: () => Promise<void> }).end()
  }
}

/**
 * Vitest global setup for a test run on the database `DATABASE_ADAPTER` selects. It runs
 * once before the test workers start, hands them what `testDatabaseAdapter` needs through
 * the environment, and returns the teardown Vitest calls after the run.
 *
 * - SQLite: makes a temporary directory for the run's database files and removes it
 *   afterwards.
 * - Postgres: needs `DATABASE_URI`. Picks a prefix for the run's database names and
 *   afterwards drops every database with that prefix.
 * - MongoDB: uses the replica set of `DATABASE_URI` when it is set, and refuses a URL
 *   that does not name the replica set. Otherwise it starts an in-memory replica set of
 *   one member with `mongodb-memory-server` (which must be installed) and stops it
 *   afterwards. A replica set, not a standalone server, because MongoDB only supports
 *   transactions on a replica set. On a server given through `DATABASE_URI` the run's
 *   databases are left behind, so point it at a server that is thrown away.
 *
 * Vitest wants a file with a default export, so a package registers it with a one-line
 * file: `export { globalSetup as default } from '@xtr-dev/payload-tx/testing'`.
 */
export const globalSetup = async (): Promise<() => Promise<void>> => {
  const adapter = testAdapterName()
  // Lower-case letters, digits and underscores only, so it is valid in a Postgres and a
  // MongoDB database name. Time and process id make it unique per run on a shared server.
  const prefix = `ptx_${Date.now().toString(36)}_${process.pid}`
  process.env[TEST_RUN_PREFIX_ENV] = prefix

  if (adapter === 'postgres') {
    const serverUri = process.env[DATABASE_URI_ENV]
    if (!serverUri) {
      throw new Error(
        `DATABASE_ADAPTER=postgres needs ${DATABASE_URI_ENV} set to a Postgres connection string, for example postgres://postgres:postgres@127.0.0.1:5432/postgres`,
      )
    }
    return () => dropPostgresDatabases(serverUri, prefix)
  }

  if (adapter === 'mongodb') {
    const serverUri = process.env[DATABASE_URI_ENV]
    if (serverUri) {
      if (!namesReplicaSet(serverUri)) {
        throw new Error(
          `${DATABASE_URI_ENV} must name the replica set (for example mongodb://127.0.0.1:27017/?replicaSet=rs0): without it Payload's MongoDB adapter runs without transactions, and tests of transactional behaviour pass without testing it`,
        )
      }
      return () => Promise.resolve()
    }

    // The specifier is held in a variable so that TypeScript and bundlers do not require
    // this optional peer dependency to be installed where it is not used.
    const memoryServerPackage = 'mongodb-memory-server'
    const { MongoMemoryReplSet } = (await import(memoryServerPackage)) as {
      MongoMemoryReplSet: {
        create: (options: {
          replSet: { count: number; storageEngine: string }
        }) => Promise<{ getUri: () => string; stop: () => Promise<unknown> }>
      }
    }
    const replicaSet = await MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: 'wiredTiger' },
    })
    process.env[DATABASE_URI_ENV] = replicaSet.getUri()
    return async () => {
      await replicaSet.stop()
    }
  }

  const directory = mkdtempSync(path.join(os.tmpdir(), 'payload-tx-test-'))
  process.env[TEST_SQLITE_DIRECTORY_ENV] = directory
  return () => {
    rmSync(directory, { force: true, recursive: true })
    return Promise.resolve()
  }
}
