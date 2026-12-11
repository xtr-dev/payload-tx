import type { Payload } from 'payload'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { supportsTransactions, warnIfNoTransactions } from '../src/index.js'
import { expectTransactions, testAdapterName } from '../src/testing/index.js'
import { rawRows, startPayload, stopPayload, transactionModes } from './helpers/testPayload.js'

const adapter = testAdapterName()

const SILENCE_ENV = 'PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING'

/** The end of every warning: who asked, and how to turn it off. */
const closing = (...plugins: string[]): string =>
  ` Reported for: ${plugins.join(', ')}. Set ${SILENCE_ENV}=true to silence this warning.`

const SQLITE_TEXT = 'Writes spanning several documents are not atomic on this database (SQLite).'

const genericText = (name: string): string =>
  `The database adapter "${name}" is running without transactions, so writes spanning several documents are not atomic on this database.`

/**
 * The warning for the test run's database when a test turns its transactions off. On
 * Postgres and MongoDB that is done in the adapter's options while the server has
 * transactions, so neither gets advice about the server: the MongoDB connection of the
 * test run names its replica set. A MongoDB server without one is in standalone.spec.ts.
 */
const textWithoutTransactions = {
  mongodb: genericText('mongoose'),
  postgres: genericText('postgres'),
  sqlite: SQLITE_TEXT,
}[adapter]

/** The ids of the transactions the adapter holds as open. */
const openTransactions = (payload: Payload): string[] =>
  Object.keys((payload.db as unknown as { sessions: Record<string, unknown> }).sessions)

/** How many documents every collection of the instance holds, Payload's own included. */
const documentCounts = async (payload: Payload): Promise<Record<string, number>> => {
  const counts: Record<string, number> = {}
  for (const slug of Object.keys(payload.collections)) {
    counts[slug] = (await payload.db.count({ collection: slug })).totalDocs
  }
  return counts
}

const spyOnWarnings = (payload: Payload) =>
  vi.spyOn(payload.logger, 'warn').mockImplementation(() => {})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe.each(transactionModes)('checking a database $label', ({ transactions }) => {
  let payload: Payload

  beforeAll(async () => {
    payload = await startPayload({ name: `support-${transactions}`, transactions })
  })
  afterAll(() => stopPayload(payload))

  // The first test of the group on purpose: the answer is remembered per instance, so
  // only the first call opens a transaction.
  it('opens a transaction to find out, rolls it back and writes nothing', async () => {
    const begin = vi.spyOn(payload.db, 'beginTransaction')
    const rollback = vi.spyOn(payload.db, 'rollbackTransaction')
    const commit = vi.spyOn(payload.db, 'commitTransaction')
    const before = await documentCounts(payload)
    expect(openTransactions(payload)).toEqual([])

    expect(await supportsTransactions(payload)).toBe(transactions)

    expect(begin).toHaveBeenCalledTimes(1)
    const id = await begin.mock.results[0].value
    if (transactions) {
      expect(typeof id).toBe('string')
      expect(rollback).toHaveBeenCalledTimes(1)
      expect(rollback).toHaveBeenCalledWith(id)
    } else {
      expect(id).toBeNull()
      expect(rollback).not.toHaveBeenCalled()
    }
    expect(commit).not.toHaveBeenCalled()
    expect(openTransactions(payload)).toEqual([])
    if (adapter === 'postgres') {
      // What the server itself says: no connection to this database is left inside a
      // transaction.
      const [{ open }] = await rawRows(
        payload,
        `SELECT count(*)::int AS open FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`,
      )
      expect(open).toBe(0)
    }
    expect(await documentCounts(payload)).toEqual(before)

    // SQLite has one write lock per database, which a transaction left open would hold.
    const post = await payload.create({ collection: 'posts', data: { title: 'after the check' } })
    await payload.delete({ id: post.id, collection: 'posts' })
  })

  it('agrees with the test setup, and asks the database only once', async () => {
    await expectTransactions(payload, { transactions })
    const begin = vi.spyOn(payload.db, 'beginTransaction')

    expect(await supportsTransactions(payload)).toBe(transactions)
    expect(await supportsTransactions(payload)).toBe(transactions)

    expect(begin).not.toHaveBeenCalled()
  })

  it(
    transactions
      ? 'logs nothing'
      : 'warns once, however often and from however many copies of the library it is asked',
    async () => {
      const warned = spyOnWarnings(payload)
      // A second evaluation of the source, as a bundler produces when two plugins each
      // bundle the library; `payload` stays the one instance.
      vi.resetModules()
      const copy = await import('../src/index.js')
      expect(copy.warnIfNoTransactions).not.toBe(warnIfNoTransactions)

      const answers = [
        await warnIfNoTransactions(payload, { plugin: '@xtr-dev/payload-a' }),
        await warnIfNoTransactions(payload, { plugin: '@xtr-dev/payload-a' }),
        await copy.warnIfNoTransactions(payload, { plugin: '@xtr-dev/payload-b' }),
        await warnIfNoTransactions(payload, { plugin: '@xtr-dev/payload-c' }),
      ]

      expect(answers).toEqual([transactions, transactions, transactions, transactions])
      if (transactions) {
        expect(warned).not.toHaveBeenCalled()
        return
      }
      expect(warned.mock.calls).toEqual([[textWithoutTransactions + closing('@xtr-dev/payload-a')]])
      // Payload advises against transactions on SQLite, so the warning must not point at
      // the option that turns them on.
      expect(String(warned.mock.calls[0][0])).not.toMatch(/transactionOptions/i)
    },
  )
})

describe('the warning on a database without transactions', () => {
  let payload: Payload

  beforeAll(async () => {
    payload = await startPayload({ name: 'support-silence', transactions: false })
  })
  afterAll(() => stopPayload(payload))

  it('is not logged while the host has silenced it, and still reports the answer', async () => {
    const warned = spyOnWarnings(payload)

    for (const value of ['true', '1']) {
      vi.stubEnv(SILENCE_ENV, value)
      expect(await warnIfNoTransactions(payload, { plugin: 'plugin-a' })).toBe(false)
    }
    expect(warned).not.toHaveBeenCalled()
  })

  it('names every plugin that asked before it was logged', async () => {
    const warned = spyOnWarnings(payload)
    vi.resetModules()
    const copy = await import('../src/index.js')

    // Anything but `true` or `1` leaves the warning on.
    vi.stubEnv(SILENCE_ENV, 'false')
    expect(
      await Promise.all([
        warnIfNoTransactions(payload, { plugin: 'plugin-b' }),
        copy.warnIfNoTransactions(payload, { plugin: 'plugin-c' }),
      ]),
    ).toEqual([false, false])

    // `plugin-a` asked while the warning was silenced, and is one of the plugins the
    // warning is about all the same.
    expect(warned.mock.calls).toEqual([
      [textWithoutTransactions + closing('plugin-a', 'plugin-b', 'plugin-c')],
    ])
  })
})

/**
 * A stand-in for a Payload instance on an adapter this library does not know, with the
 * two adapter methods and the logger the check uses.
 */
const fakePayload = (
  beginTransaction: () => Promise<null | string>,
  name: string | undefined = 'third-party',
) => {
  const instance = {
    db: { name, beginTransaction: vi.fn(beginTransaction), rollbackTransaction: vi.fn() },
    logger: { warn: vi.fn() },
  }
  return { ...instance, payload: instance as unknown as Payload }
}

describe('on an adapter the library does not know', () => {
  it('warns in general terms when it has no transactions', async () => {
    const named = fakePayload(() => Promise.resolve(null))
    expect(await warnIfNoTransactions(named.payload, { plugin: ' plugin-a ' })).toBe(false)
    expect(named.logger.warn.mock.calls).toEqual([
      [genericText('third-party') + closing('plugin-a')],
    ])

    const unnamed = fakePayload(() => Promise.resolve(null), '')
    await warnIfNoTransactions(unnamed.payload, { plugin: 'plugin-a' })
    expect(unnamed.logger.warn.mock.calls[0][0]).toMatch(
      /^The database adapter is running without transactions, so/,
    )
  })

  it('rolls back the transaction it opened and logs nothing when it has them', async () => {
    const { db, logger, payload } = fakePayload(() => Promise.resolve('tx-1'))
    expect(await warnIfNoTransactions(payload, { plugin: 'plugin-a' })).toBe(true)
    expect(db.rollbackTransaction.mock.calls).toEqual([['tx-1']])
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('passes on the error of a check that fails, and checks again the next time', async () => {
    let reachable = false
    const { db, logger, payload } = fakePayload(() =>
      reachable ? Promise.resolve(null) : Promise.reject(new Error('connection refused')),
    )

    await expect(supportsTransactions(payload)).rejects.toThrow('connection refused')
    await expect(warnIfNoTransactions(payload, { plugin: 'plugin-a' })).rejects.toThrow(
      'connection refused',
    )
    // A database that could not be asked is not reported as one without transactions.
    expect(logger.warn).not.toHaveBeenCalled()

    reachable = true
    expect(await warnIfNoTransactions(payload, { plugin: 'plugin-a' })).toBe(false)
    expect(db.beginTransaction).toHaveBeenCalledTimes(3)
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('refuses a call without the Payload instance or the name of the plugin', async () => {
    const { db, payload } = fakePayload(() => Promise.resolve(null))

    await expect(supportsTransactions(undefined as unknown as Payload)).rejects.toThrow(
      'supportsTransactions: the first argument must be the Payload instance',
    )
    await expect(
      warnIfNoTransactions({ plugin: 'plugin-a' } as unknown as Payload, { plugin: 'plugin-a' }),
    ).rejects.toThrow('warnIfNoTransactions: the first argument must be the Payload instance')
    for (const options of [undefined, {}, { plugin: '' }, { plugin: '  ' }, { plugin: 7 }]) {
      await expect(warnIfNoTransactions(payload, options as never)).rejects.toThrow(
        /`plugin` must be the name of the calling plugin/,
      )
    }
    expect(db.beginTransaction).not.toHaveBeenCalled()
  })
})
