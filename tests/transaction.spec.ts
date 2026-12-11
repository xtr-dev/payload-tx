import type { Payload, PayloadRequest } from 'payload'

import { createLocalReq } from 'payload'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { getTransactionID, getTransactionSession, hasActiveTransaction } from '../src/index.js'
import { expectTransactions, testAdapterName, testUsesTransactions } from '../src/testing/index.js'
import {
  hooks,
  resetHooks,
  startPayload,
  stopPayload,
  transactionModes,
} from './helpers/testPayload.js'

const adapter = testAdapterName()

const reqWith = async (payload: Payload, transactionID: unknown): Promise<PayloadRequest> => {
  const req = await createLocalReq({}, payload)
  req.transactionID = transactionID as PayloadRequest['transactionID']
  return req
}

describe('the database of the test run', () => {
  let payload: Payload

  beforeAll(async () => {
    payload = await startPayload({ name: 'default' })
  })
  afterAll(() => stopPayload(payload))

  // On Postgres and MongoDB this is the test that fails when the server, or the
  // connection string, silently leaves Payload without transactions.
  it('has transactions exactly when the adapter is expected to', async () => {
    expect(testUsesTransactions()).toBe(adapter !== 'sqlite')
    await expectTransactions(payload)

    const id = await payload.db.beginTransaction()
    expect(id === null ? 'none' : typeof id).toBe(adapter === 'sqlite' ? 'none' : 'string')
    if (id) {
      await payload.db.rollbackTransaction(id)
    }
  })

  it('expectTransactions fails when the adapter does not behave as the options say', async () => {
    await expect(
      expectTransactions(payload, { transactions: adapter === 'sqlite' }),
    ).rejects.toThrow(adapter === 'sqlite' ? /to use transactions/ : /to run without transactions/)
  })
})

describe.each(transactionModes)('transaction lookup $label', ({ transactions }) => {
  let payload: Payload

  beforeAll(async () => {
    payload = await startPayload({ name: `lookup-${transactions}`, transactions })
  })
  afterEach(resetHooks)
  afterAll(() => stopPayload(payload))

  it('runs on a database that matches the mode', async () => {
    await expectTransactions(payload, { transactions })
  })

  // The state a MongoDB server is in when its connection string does not name the
  // replica set, or SQLite by default: no error anywhere, just no transactions.
  it.runIf(!transactions)(
    'expectTransactions notices a database that silently runs without transactions',
    async () => {
      await expect(expectTransactions(payload, { transactions: true })).rejects.toThrow(
        /to use transactions/,
      )
    },
  )

  it('reports no transaction for anything that is not an open transaction of the adapter', async () => {
    expect(await getTransactionID(payload, undefined)).toBeUndefined()
    expect(await getTransactionID(payload, null)).toBeUndefined()
    expect(await getTransactionID(payload, await reqWith(payload, undefined))).toBeUndefined()
    expect(await getTransactionID(payload, await reqWith(payload, null))).toBeUndefined()
    // What an adapter without transactions leaves on the request.
    expect(
      await getTransactionID(payload, await reqWith(payload, Promise.resolve(null))),
    ).toBeUndefined()
    // What Payload's data loader turns that promise into.
    expect(await getTransactionID(payload, await reqWith(payload, {}))).toBeUndefined()
    expect(
      await getTransactionID(payload, await reqWith(payload, Promise.resolve({}))),
    ).toBeUndefined()
    // A transaction that could not be opened.
    expect(
      await getTransactionID(
        payload,
        await reqWith(payload, Promise.reject(new Error('no connection'))),
      ),
    ).toBeUndefined()
    // An id the adapter has no open transaction for, e.g. one that has ended.
    const ended = '1b0c0e1e-0000-4000-8000-000000000000'
    expect(await getTransactionID(payload, await reqWith(payload, ended))).toBeUndefined()
    expect(
      await getTransactionID(payload, await reqWith(payload, Promise.resolve(ended))),
    ).toBeUndefined()
    expect(await getTransactionID(payload, { transactionID: ended })).toBeUndefined()
    expect(await hasActiveTransaction(payload, await reqWith(payload, ended))).toBe(false)
    expect(await getTransactionSession(payload, await reqWith(payload, ended))).toBeUndefined()
    expect(await getTransactionSession(payload, undefined)).toBeUndefined()
  })

  // A call in the order of an earlier design, or from untyped code, must not end up
  // answering without having asked the adapter.
  it('refuses to answer without the Payload instance as first argument', async () => {
    const req = { transactionID: 'unchecked' }
    await expect(getTransactionID(req as never, payload as never)).rejects.toThrow(
      /first argument must be the Payload instance/,
    )
    await expect(hasActiveTransaction(undefined as never, req)).rejects.toThrow(
      /first argument must be the Payload instance/,
    )
    await expect(getTransactionSession(req as never, payload as never)).rejects.toThrow(
      /first argument must be the Payload instance/,
    )
  })

  it.runIf(transactions)('reports a transaction from when it is opened until it ends', async () => {
    for (const end of ['commitTransaction', 'rollbackTransaction'] as const) {
      const transactionID = (await payload.db.beginTransaction())!
      const req = await reqWith(payload, transactionID)

      expect(await getTransactionID(payload, req)).toBe(transactionID)
      expect(
        await getTransactionID(payload, await reqWith(payload, Promise.resolve(transactionID))),
      ).toBe(transactionID)
      // A partial request, as the Local API accepts it, has no `payload` to find the adapter with.
      expect(await getTransactionID(payload, { transactionID })).toBe(transactionID)
      expect(await hasActiveTransaction(payload, req)).toBe(true)
      expect(await getTransactionSession(payload, req)).toBeDefined()

      await payload.db[end](transactionID)

      // The request still carries the id, but the adapter no longer holds the transaction.
      expect(req.transactionID).toBe(transactionID)
      expect(await getTransactionID(payload, req)).toBeUndefined()
      expect(await getTransactionID(payload, { transactionID })).toBeUndefined()
      expect(await hasActiveTransaction(payload, req)).toBe(false)
      expect(await getTransactionSession(payload, req)).toBeUndefined()
    }
  })

  // The helpers read `payload.db.sessions`, which is not part of Payload's public API.
  // This pins down the shape they rely on, so a Payload release that changes it fails
  // here with a clear message rather than in a helper's caller.
  it.runIf(transactions)('finds open transactions in the registry the adapter keeps', async () => {
    const sessions = (payload.db as unknown as { sessions?: Record<string, unknown> }).sessions
    expect(sessions).toBeTypeOf('object')

    const transactionID = (await payload.db.beginTransaction())!
    const entry = sessions![String(transactionID)] as {
      db?: unknown
      inTransaction?: () => boolean
    }
    expect(entry).toBeDefined()

    const session = await getTransactionSession(payload, { transactionID })
    if (adapter === 'mongodb') {
      // The MongoDB adapter registers the ClientSession itself.
      expect(session).toBe(entry)
      expect(entry.inTransaction?.()).toBe(true)
    } else {
      // The Drizzle adapters register an object that holds the Drizzle transaction.
      expect(entry.db).toBeDefined()
      expect(session).toBe(entry.db)
    }

    await payload.db.rollbackTransaction(transactionID)
    expect(sessions![String(transactionID)]).toBeUndefined()
  })

  it('tells a hook whether its operation runs in a transaction', async () => {
    const seen: Array<{ active: boolean; id: unknown }> = []
    hooks.first = async ({ req }) => {
      seen.push({
        id: await getTransactionID(payload, req),
        active: await hasActiveTransaction(payload, req),
      })
    }

    await payload.create({ collection: 'posts', data: { title: 'in a hook' } })

    expect(seen).toHaveLength(1)
    expect(seen[0].active).toBe(transactions)
    expect(typeof seen[0].id).toBe(transactions ? 'string' : 'undefined')
  })

  // Populating a relationship makes Payload's data loader rewrite `req.transactionID`
  // from a JSON cache key. Without transactions that leaves an empty object where the
  // (promise of a) missing id was, which must not be taken for a transaction; with
  // transactions the id has to survive.
  it('is not misled by what the data loader leaves on a request that populated a relationship', async () => {
    const post = await payload.create({ collection: 'posts', data: { title: 'related' } })
    const seen: Array<{ active: boolean; id: unknown }> = []
    hooks.first = async ({ req }) => {
      seen.push({
        id: await getTransactionID(payload, req),
        active: await hasActiveTransaction(payload, req),
      })
    }

    const req = await createLocalReq({}, payload)
    const article = await payload.create({
      collection: 'articles',
      data: { post: post.id },
      depth: 1,
      req,
    })
    expect((article.post as { id: unknown }).id).toEqual(post.id)
    // A second operation on the request that has populated a relationship before.
    await payload.update({ collection: 'articles', id: article.id, data: {}, depth: 1, req })

    expect(seen).toHaveLength(2)
    for (const entry of seen) {
      expect(entry.active).toBe(transactions)
      expect(typeof entry.id).toBe(transactions ? 'string' : 'undefined')
    }
    // Both operations have ended, so whatever the request still carries is no transaction.
    expect(await getTransactionID(payload, req)).toBeUndefined()
  })
})
