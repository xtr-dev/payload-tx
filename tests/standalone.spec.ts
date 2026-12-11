import type { Payload } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  claimUpdate,
  deferUntilCommitted,
  executeSqlUpdate,
  getTransactionID,
  getTransactionSession,
  hasActiveTransaction,
  resolveSqlTable,
  runAfterCommit,
  supportsTransactions,
  TransactionNotOpenError,
  warnIfNoTransactions,
} from '../src/index.js'
import { expectTransactions } from '../src/testing/index.js'
import { hooks, resetHooks, startPayload, stopPayload } from './helpers/testPayload.js'

/**
 * Connection string of a MongoDB server that is not a replica set, for example
 * `mongodb://127.0.0.1:27018/`. Such a server has no transactions at all, which is what
 * a default local MongoDB and many small deployments are. The rest of the suite only
 * imitates it, by turning transactions off on a replica set; this file runs against the
 * real thing, whatever `DATABASE_ADAPTER` the run was started with.
 */
const serverUri = process.env.STANDALONE_MONGODB_URI

describe.runIf(serverUri)('on a MongoDB server that is not a replica set', () => {
  let payload: Payload

  beforeAll(async () => {
    const url = new URL(serverUri!)
    // A database of its own per run; the server is one that is thrown away afterwards.
    url.pathname = `/ptx_standalone_${Date.now().toString(36)}_${process.pid}`
    payload = await startPayload({
      name: 'standalone',
      db: mongooseAdapter({ ensureIndexes: true, url: url.toString() }),
    })
  })
  afterEach(() => {
    resetHooks()
    vi.restoreAllMocks()
  })
  afterAll(() => stopPayload(payload))

  it('really is a server without transactions', async () => {
    const client = (
      payload.db as unknown as {
        connection: {
          getClient: () => {
            db: (name: string) => { command: (command: object) => Promise<{ setName?: string }> }
          }
        }
      }
    ).connection.getClient()
    expect((await client.db('admin').command({ hello: 1 })).setName).toBeUndefined()

    expect(await payload.db.beginTransaction()).toBeNull()
    await expectTransactions(payload, { transactions: false })
    await expect(expectTransactions(payload, { transactions: true })).rejects.toThrow(
      /to use transactions/,
    )
  })

  it('warns once that MongoDB needs a replica set for transactions', async () => {
    const warned = vi.spyOn(payload.logger, 'warn').mockImplementation(() => {})

    expect(await supportsTransactions(payload)).toBe(false)
    expect(await warnIfNoTransactions(payload, { plugin: '@xtr-dev/payload-a' })).toBe(false)
    expect(await warnIfNoTransactions(payload, { plugin: '@xtr-dev/payload-b' })).toBe(false)

    expect(warned.mock.calls).toEqual([
      [
        'MongoDB is running without transactions, so writes spanning several documents are not atomic. Running MongoDB as a replica set (a single node is enough) with `replicaSet` in the connection URL enables transactions. Reported for: @xtr-dev/payload-a. Set PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true to silence this warning.',
      ],
    ])
  })

  it('reports no transaction to a hook, and leaves the work to the caller', async () => {
    const work = vi.fn(() => Promise.resolve('done'))
    const seen: unknown[] = []
    hooks.first = async ({ req }) => {
      seen.push({
        active: await hasActiveTransaction(payload, req),
        deferral: await deferUntilCommitted(payload, req, work),
        id: await getTransactionID(payload, req),
        session: await getTransactionSession(payload, req),
      })
    }

    const post = await payload.create({ collection: 'posts', data: { title: 'standalone' } })
    // A request that has populated a relationship carries an empty object as
    // `transactionID`, which is no transaction either.
    await payload.create({ collection: 'articles', data: { post: post.id }, depth: 1 })

    const none = {
      active: false,
      deferral: { status: 'no-transaction' },
      id: undefined,
      session: undefined,
    }
    expect(seen).toEqual([none, none])
    expect(work).not.toHaveBeenCalled()
  })

  it('refuses to register after-commit work, as there is never a commit to wait for', () => {
    expect(() => runAfterCommit(payload, 'no-such-transaction', () => Promise.resolve())).toThrow(
      TransactionNotOpenError,
    )
  })

  it('claims a document for exactly one of several simultaneous callers', async () => {
    const task = await payload.create({ collection: 'tasks', data: { status: 'pending' } })
    const callers = Array.from({ length: 12 }, (_, index) => `worker-${index}`)

    const results = await Promise.all(
      callers.map((owner) =>
        claimUpdate(payload, {
          id: task.id,
          collection: 'tasks',
          onlyIf: { firedAt: null, status: 'pending' },
          set: { firedAt: new Date(), owner, status: 'running' },
        }),
      ),
    )

    const winners = callers.filter((_, index) => results[index])
    expect(winners).toHaveLength(1)
    expect(await payload.findByID({ id: task.id, collection: 'tasks' })).toMatchObject({
      owner: winners[0],
      status: 'running',
    })
    expect(
      await claimUpdate(payload, { id: 'nope', collection: 'tasks', set: { status: 'done' } }),
    ).toBe(false)
  })

  it('has no SQL to offer', async () => {
    expect(resolveSqlTable(payload, 'tasks')).toBeUndefined()
    await expect(
      executeSqlUpdate(payload, undefined, 'UPDATE "tasks" SET "attempts" = 1 RETURNING "id"'),
    ).rejects.toThrow(/cannot run raw SQL/)
  })
})
