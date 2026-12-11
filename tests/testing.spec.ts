import { existsSync } from 'fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  globalSetup,
  testAdapterName,
  testDatabaseAdapter,
  testUsesTransactions,
} from '../src/testing/index.js'

/**
 * These tests change the environment variables the helpers read. Each test file runs in a
 * process of its own, and the variables are put back after every test, so the other
 * files keep the database the run was started on.
 */
const VARIABLES = [
  'DATABASE_ADAPTER',
  'DATABASE_URI',
  'PAYLOAD_TX_TEST_RUN_PREFIX',
  'PAYLOAD_TX_TEST_SQLITE_DIRECTORY',
] as const

describe('test database selection', () => {
  let saved: Record<string, string | undefined>

  beforeEach(() => {
    saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]))
  })
  afterEach(() => {
    for (const name of VARIABLES) {
      if (saved[name] === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = saved[name]
      }
    }
  })

  it('reads the adapter from DATABASE_ADAPTER, with SQLite as the default', () => {
    delete process.env.DATABASE_ADAPTER
    expect(testAdapterName()).toBe('sqlite')
    expect(testUsesTransactions()).toBe(false)
    expect(testUsesTransactions({ transactions: true })).toBe(true)

    process.env.DATABASE_ADAPTER = 'postgres'
    expect(testAdapterName()).toBe('postgres')
    expect(testUsesTransactions()).toBe(true)
    expect(testUsesTransactions({ transactions: false })).toBe(false)

    process.env.DATABASE_ADAPTER = 'mongodb'
    expect(testAdapterName()).toBe('mongodb')
    expect(testUsesTransactions()).toBe(true)

    process.env.DATABASE_ADAPTER = 'mysql'
    expect(() => testAdapterName()).toThrow(/must be sqlite, postgres or mongodb/)
  })

  // Without `replicaSet` in the URL Payload's MongoDB adapter turns transactions off
  // without saying so, and every test of transactional behaviour then passes untested.
  it('refuses a MongoDB URL that does not name the replica set', async () => {
    process.env.DATABASE_ADAPTER = 'mongodb'
    for (const uri of [
      'mongodb://127.0.0.1:27017/',
      'mongodb://127.0.0.1:27017/?directConnection=true',
      'not a url',
    ]) {
      process.env.DATABASE_URI = uri
      await expect(globalSetup()).rejects.toThrow(/must name the replica set/)
      // The same check guards a config built without the global setup's blessing.
      process.env.PAYLOAD_TX_TEST_RUN_PREFIX = 'ptx_check'
      expect(() => testDatabaseAdapter({ name: 'no-replica-set' })).toThrow(
        /must name the replica set/,
      )
    }
  })

  it('accepts a MongoDB URL that names the replica set, and leaves the server alone afterwards', async () => {
    process.env.DATABASE_ADAPTER = 'mongodb'
    process.env.DATABASE_URI = 'mongodb://127.0.0.1:27017/?replicaSet=rs0'

    const teardown = await globalSetup()

    expect(process.env.PAYLOAD_TX_TEST_RUN_PREFIX).toMatch(/^ptx_[a-z0-9]+_\d+$/)
    expect(process.env.DATABASE_URI).toBe('mongodb://127.0.0.1:27017/?replicaSet=rs0')
    await teardown()
  })

  it('needs a server for Postgres, and the global setup for both servers', async () => {
    process.env.DATABASE_ADAPTER = 'postgres'
    delete process.env.DATABASE_URI
    await expect(globalSetup()).rejects.toThrow(/needs DATABASE_URI/)

    process.env.DATABASE_URI = 'postgres://postgres:postgres@127.0.0.1:5432/postgres'
    delete process.env.PAYLOAD_TX_TEST_RUN_PREFIX
    expect(() => testDatabaseAdapter({ name: 'no-setup' })).toThrow(/need the global setup/)
    process.env.DATABASE_ADAPTER = 'mongodb'
    expect(() => testDatabaseAdapter({ name: 'no-setup' })).toThrow(/need the global setup/)
  })

  it('gives a SQLite run a temporary directory and removes it afterwards', async () => {
    process.env.DATABASE_ADAPTER = 'sqlite'

    const teardown = await globalSetup()
    const directory = process.env.PAYLOAD_TX_TEST_SQLITE_DIRECTORY!

    expect(existsSync(directory)).toBe(true)
    expect(testDatabaseAdapter({ name: 'sqlite-file' })).toBeDefined()
    await teardown()
    expect(existsSync(directory)).toBe(false)
  })

  it('builds a SQLite adapter without any setup', () => {
    process.env.DATABASE_ADAPTER = 'sqlite'
    delete process.env.PAYLOAD_TX_TEST_RUN_PREFIX
    delete process.env.PAYLOAD_TX_TEST_SQLITE_DIRECTORY

    expect(testDatabaseAdapter({ name: 'no-setup' })).toBeDefined()
  })
})
