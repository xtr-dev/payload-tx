import type { Payload, PayloadRequest } from 'payload'

import type { Deferral } from '../src/index.js'

import { createLocalReq } from 'payload'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  deferUntilCommitted,
  getTransactionID,
  runAfterCommit,
  TransactionNotOpenError,
  withoutTransaction,
} from '../src/index.js'
import { UNOBSERVED_END_CHECK_INTERVAL_MS } from '../src/afterCommit.js'
import { expectTransactions, testAdapterName } from '../src/testing/index.js'
import {
  commitFailuresSurface,
  hooks,
  rawRows,
  resetHooks,
  startPayload,
  stopPayload,
} from './helpers/testPayload.js'

const adapter = testAdapterName()

/** Whether a post with this title can be read on a connection of its own, i.e. is committed. */
const isStored = async (payload: Payload, title: string): Promise<boolean> => {
  const { docs } = await payload.find({
    collection: 'posts',
    depth: 0,
    where: { title: { equals: title } },
  })
  return docs.length === 1
}

/** The completion of work that is expected to have been deferred. */
const completionOf = <T>(deferral: Deferral<T>): Promise<null | T> => {
  if (deferral.status !== 'deferred') {
    throw new Error(`Expected the work to be deferred, but the status is ${deferral.status}`)
  }
  return deferral.completion
}

let counter = 0
const uniqueTitle = (): string => `post-${Date.now()}-${++counter}`

// Hooks only run inside a transaction when the database has them. Postgres always does,
// MongoDB does on a replica set, and SQLite when the adapter is told to, which
// `transactions: true` does.
describe('work deferred until a database transaction has committed', () => {
  let payload: Payload

  beforeAll(async () => {
    payload = await startPayload({ name: 'after-commit', transactions: true })
  })
  afterEach(() => {
    resetHooks()
    vi.restoreAllMocks()
  })
  afterAll(() => stopPayload(payload))

  it('runs on a database with transactions', async () => {
    await expectTransactions(payload, { transactions: true })
  })

  // The work is registered from inside the hook, so the adapter's commit method is
  // replaced after Payload opened the operation's transaction and before it commits it.
  // The callback running at all therefore shows that Payload looks `commitTransaction`
  // up on the adapter when it commits, which the whole mechanism depends on.
  it('runs the work once the operation that registered it has committed, before that operation returns', async () => {
    const title = uniqueTitle()
    const storedWhenRun: boolean[] = []
    hooks.first = async ({ req }) => {
      const transactionID = await getTransactionID(payload, req)
      expect(transactionID).toBeDefined()
      runAfterCommit(payload, transactionID!, async () => {
        // Read on a connection of its own: the post is only there after the commit.
        storedWhenRun.push(await isStored(payload, title))
      })
      expect(storedWhenRun).toEqual([])
    }

    await payload.create({ collection: 'posts', data: { title } })

    expect(storedWhenRun).toEqual([true])
  })

  it('runs nothing, and says so, when the operation is rolled back', async () => {
    const title = uniqueTitle()
    const ran = vi.fn(() => Promise.resolve())
    const dropped = vi.fn()
    hooks.first = async ({ req }) => {
      runAfterCommit(payload, (await getTransactionID(payload, req))!, ran, dropped)
    }
    // A later hook fails the operation after the work was registered.
    hooks.second = () => {
      throw new Error('host hook rejected the post')
    }

    await expect(payload.create({ collection: 'posts', data: { title } })).rejects.toThrow(
      'host hook rejected the post',
    )

    expect(ran).not.toHaveBeenCalled()
    expect(dropped).toHaveBeenCalledTimes(1)
    expect(await isStored(payload, title)).toBe(false)

    // The dropped work does not come back with a later transaction.
    resetHooks()
    await payload.create({ collection: 'posts', data: { title: uniqueTitle() } })
    expect(ran).not.toHaveBeenCalled()
  })

  it('waits for the commit of a transaction the caller owns, and runs the work in the order it was registered', async () => {
    const titles = [uniqueTitle(), uniqueTitle()]
    const order: string[] = []
    hooks.first = async ({ doc, req }) => {
      runAfterCommit(payload, (await getTransactionID(payload, req))!, async () => {
        // Later work must wait for earlier work, however long that takes.
        await new Promise((resolve) => setTimeout(resolve, doc.title === titles[0] ? 30 : 0))
        order.push(`${doc.title}:${await isStored(payload, doc.title)}`)
      })
    }
    const transactionID = (await payload.db.beginTransaction())!
    const req = { transactionID } as Partial<PayloadRequest>

    await payload.create({ collection: 'posts', data: { title: titles[0] }, req })
    await payload.create({ collection: 'posts', data: { title: titles[1] }, req })

    // Both operations have returned, but nothing is committed yet.
    expect(order).toEqual([])

    await payload.db.commitTransaction(transactionID)

    expect(order).toEqual([`${titles[0]}:true`, `${titles[1]}:true`])
  })

  it('accepts the promise of a transaction id when the transaction is ended', async () => {
    const ran = vi.fn(() => Promise.resolve())
    const dropped = vi.fn()

    const committedID = (await payload.db.beginTransaction())!
    runAfterCommit(payload, committedID, ran)
    await payload.db.commitTransaction(Promise.resolve(committedID) as never)
    expect(ran).toHaveBeenCalledTimes(1)

    const rolledBackID = (await payload.db.beginTransaction())!
    runAfterCommit(payload, rolledBackID, ran, dropped)
    await payload.db.rollbackTransaction(Promise.resolve(rolledBackID) as never)
    expect(ran).toHaveBeenCalledTimes(1)
    expect(dropped).toHaveBeenCalledTimes(1)
  })

  it('runs nothing when a transaction the caller owns is rolled back', async () => {
    const title = uniqueTitle()
    const ran = vi.fn(() => Promise.resolve())
    const dropped = vi.fn()
    hooks.first = async ({ req }) => {
      runAfterCommit(payload, (await getTransactionID(payload, req))!, ran, dropped)
    }
    const transactionID = (await payload.db.beginTransaction())!

    await payload.create({ collection: 'posts', data: { title }, req: { transactionID } })
    await payload.db.rollbackTransaction(transactionID)

    expect(ran).not.toHaveBeenCalled()
    expect(dropped).toHaveBeenCalledTimes(1)
    expect(await isStored(payload, title)).toBe(false)
  })

  // Both built-in adapters return quietly from `commitTransaction` for a transaction they
  // no longer hold. That is not a commit, so the work must not run.
  it('runs nothing when the transaction was already gone by the time it is committed', async () => {
    const ran = vi.fn(() => Promise.resolve())
    const dropped = vi.fn()
    const transactionID = (await payload.db.beginTransaction())!
    runAfterCommit(payload, transactionID, ran, dropped)

    // Ends the transaction behind the wrapped methods' back.
    const sessions = (payload.db as unknown as { sessions: Record<string, unknown> }).sessions
    const session = sessions[String(transactionID)] as {
      abortTransaction?: () => Promise<void>
      endSession?: () => Promise<void>
      reject?: () => Promise<void>
    }
    if (adapter === 'mongodb') {
      await session.abortTransaction!()
      await session.endSession!()
    } else {
      await session.reject!()
    }
    delete sessions[String(transactionID)]

    await payload.db.commitTransaction(transactionID)

    expect(ran).not.toHaveBeenCalled()
    expect(dropped).toHaveBeenCalledTimes(1)
  })

  it('logs work that fails instead of failing the commit, and still runs the rest', async () => {
    const logged = vi.spyOn(payload.logger, 'error').mockImplementation(() => {})
    const ranAfterFailure = vi.fn(() => Promise.resolve())
    const transactionID = (await payload.db.beginTransaction())!
    runAfterCommit(payload, transactionID, () =>
      Promise.reject(new Error('could not send the email')),
    )
    runAfterCommit(payload, transactionID, ranAfterFailure)

    await expect(payload.db.commitTransaction(transactionID)).resolves.toBeUndefined()

    expect(ranAfterFailure).toHaveBeenCalledTimes(1)
    expect(logged).toHaveBeenCalledTimes(1)
    expect(logged.mock.calls[0][0]).toEqual({ error: 'could not send the email' })
  })

  it('keeps a rollback from being hidden by an onDropped handler that throws', async () => {
    const logged = vi.spyOn(payload.logger, 'error').mockImplementation(() => {})
    const dropped = vi.fn()
    const transactionID = (await payload.db.beginTransaction())!
    runAfterCommit(
      payload,
      transactionID,
      () => Promise.resolve(),
      () => {
        throw new Error('handler failed')
      },
    )
    runAfterCommit(payload, transactionID, () => Promise.resolve(), dropped)

    await expect(payload.db.rollbackTransaction(transactionID)).resolves.toBeUndefined()

    expect(dropped).toHaveBeenCalledTimes(1)
    expect(logged).toHaveBeenCalledTimes(1)
  })

  it('still runs work whose transaction was committed without the wrapped method seeing it', async () => {
    const warned = vi.spyOn(payload.logger, 'warn').mockImplementation(() => {})
    const ran = vi.fn(() => Promise.resolve())
    const transactionID = (await payload.db.beginTransaction())!
    runAfterCommit(payload, transactionID, ran)
    const sessions = (payload.db as unknown as { sessions: Record<string, unknown> }).sessions
    const session = sessions[String(transactionID)] as {
      commitTransaction?: () => Promise<void>
      endSession?: () => Promise<void>
      resolve?: () => Promise<void>
    }
    // Commits on the session itself and takes it out of the registry, which is what the
    // adapter's own `commitTransaction` does. Host code that kept a reference to that
    // method from before it was wrapped, or that ends the transaction on the database
    // client, has the same effect.
    if (adapter === 'mongodb') {
      await session.commitTransaction!()
      await session.endSession!()
    } else {
      await session.resolve!()
    }
    delete sessions[String(transactionID)]
    expect(ran).not.toHaveBeenCalled()

    // The periodic check finds that the transaction is gone and runs the work.
    await vi.waitFor(() => expect(ran).toHaveBeenCalledTimes(1), {
      interval: 100,
      timeout: UNOBSERVED_END_CHECK_INTERVAL_MS * 5,
    })
    expect(warned).toHaveBeenCalledTimes(1)
  })

  // Work can only wait for a transaction that is still open. For one that has ended there
  // is no commit left to wait for, and nothing may be made up in its place.
  describe('work registered for a transaction that is no longer open', () => {
    // Everything these tests expect never to run, and how often each had run when its
    // test ended. The last test checks the counts again after the periodic check for
    // transactions that ended unseen has had its turn.
    const mustStayAsItIs: Array<{ calls: number; spy: ReturnType<typeof vi.fn> }> = []
    const keepWatching = (...spies: Array<ReturnType<typeof vi.fn>>): void => {
      for (const spy of spies) {
        mustStayAsItIs.push({ calls: spy.mock.calls.length, spy })
      }
    }

    it('refuses work for a transaction that has already been rolled back or committed', async () => {
      const ran = vi.fn(() => Promise.resolve())
      const dropped = vi.fn()

      for (const end of ['rollbackTransaction', 'commitTransaction'] as const) {
        const transactionID = (await payload.db.beginTransaction())!
        await payload.db[end](transactionID)

        expect(() => runAfterCommit(payload, transactionID, ran, dropped)).toThrow(
          TransactionNotOpenError,
        )
      }
      expect(() => runAfterCommit(payload, 'never-was-a-transaction', ran, dropped)).toThrow(
        /is not open/,
      )

      expect(ran).not.toHaveBeenCalled()
      expect(dropped).not.toHaveBeenCalled()
      keepWatching(ran, dropped)
    })

    it('tells work registered from an onDropped handler that it is dropped too', async () => {
      const ran = vi.fn(() => Promise.resolve())
      const dropped = vi.fn()
      const transactionID = (await payload.db.beginTransaction())!
      runAfterCommit(
        payload,
        transactionID,
        () => Promise.resolve(),
        () => runAfterCommit(payload, transactionID, ran, dropped),
      )

      await payload.db.rollbackTransaction(transactionID)

      expect(ran).not.toHaveBeenCalled()
      expect(dropped).toHaveBeenCalledTimes(1)
      keepWatching(ran, dropped)
    })

    it('runs work registered by after-commit work before the commit returns', async () => {
      const warned = vi.spyOn(payload.logger, 'warn').mockImplementation(() => {})
      const order: string[] = []
      const late = vi.fn(() => Promise.resolve(void order.push('registered by the first')))
      const lateDropped = vi.fn()
      const transactionID = (await payload.db.beginTransaction())!
      runAfterCommit(payload, transactionID, () => {
        order.push('first')
        runAfterCommit(payload, transactionID, late, lateDropped)
        return Promise.resolve()
      })
      runAfterCommit(payload, transactionID, () => Promise.resolve(void order.push('second')))

      await payload.db.commitTransaction(transactionID)

      expect(order).toEqual(['first', 'second', 'registered by the first'])
      expect(lateDropped).not.toHaveBeenCalled()
      expect(warned).not.toHaveBeenCalled()
      keepWatching(late, lateDropped)
      // Once the commit has returned, the transaction is simply over.
      expect(() => runAfterCommit(payload, transactionID, late)).toThrow(TransactionNotOpenError)
    })

    it('does not defer, and does not call the work, for a request that outlived its transaction', async () => {
      const work = vi.fn(() => Promise.resolve('done'))
      const transactionID = (await payload.db.beginTransaction())!
      const full = await createLocalReq({}, payload)
      full.transactionID = transactionID
      await payload.db.rollbackTransaction(transactionID)

      expect(await deferUntilCommitted(payload, full, work)).toEqual({
        status: 'transaction-ended',
      })
      // A partial request has no `payload` of its own to find the adapter with.
      expect(await deferUntilCommitted(payload, { transactionID } as PayloadRequest, work)).toEqual(
        { status: 'transaction-ended' },
      )
      expect(work).not.toHaveBeenCalled()
      keepWatching(work)
    })

    it('runs none of it later either', async () => {
      const warned = vi.spyOn(payload.logger, 'warn').mockImplementation(() => {})
      expect(mustStayAsItIs).toHaveLength(7)

      await new Promise((resolve) => setTimeout(resolve, UNOBSERVED_END_CHECK_INTERVAL_MS + 500))

      for (const { calls, spy } of mustStayAsItIs) {
        expect(spy).toHaveBeenCalledTimes(calls)
      }
      expect(warned).not.toHaveBeenCalled()
    })
  })

  describe('a transaction that does not commit', () => {
    type Session = {
      commitTransaction?: () => Promise<void>
      reject?: () => Promise<void>
      resolve?: () => Promise<void>
    }
    const sessionOf = (transactionID: unknown): Session =>
      (payload.db as unknown as { sessions: Record<string, Session> }).sessions[
        String(transactionID)
      ]

    /**
     * Makes the commit of the transaction fail the way a database does: the transaction
     * is rolled back and the adapter's commit rejects.
     */
    const failTheCommit = (transactionID: unknown): void => {
      const session = sessionOf(transactionID)
      if (adapter === 'mongodb') {
        session.commitTransaction = () => Promise.reject(new Error('the commit failed'))
        return
      }
      const rollBack = session.reject!
      session.resolve = async () => {
        await rollBack()
        throw new Error('the commit failed')
      }
    }

    // Payload's Drizzle adapters before 3.95.0 swallow the error of a failed commit, so
    // there it cannot be told from a successful one; see the README.
    it.runIf(adapter === 'mongodb' || commitFailuresSurface())(
      'runs nothing, and says so, when the commit of an operation throws',
      async () => {
        const title = uniqueTitle()
        const ran = vi.fn(() => Promise.resolve())
        const dropped = vi.fn()
        hooks.first = async ({ req }) => {
          const transactionID = (await getTransactionID(payload, req))!
          runAfterCommit(payload, transactionID, ran, dropped)
          failTheCommit(transactionID)
        }

        await expect(payload.create({ collection: 'posts', data: { title } })).rejects.toThrow(
          'the commit failed',
        )

        expect(ran).not.toHaveBeenCalled()
        // Once, although Payload follows the failed commit with a rollback.
        expect(dropped).toHaveBeenCalledTimes(1)
        expect(await isStored(payload, title)).toBe(false)
      },
    )

    it.runIf(adapter === 'mongodb' || commitFailuresSurface())(
      'resolves the completion of deferred work to null when the commit throws',
      async () => {
        const work = vi.fn(() => Promise.resolve('done'))
        const req = await createLocalReq({}, payload)
        const transactionID = (await payload.db.beginTransaction())!
        req.transactionID = transactionID
        const deferred = await deferUntilCommitted(payload, req, work)
        failTheCommit(transactionID)

        await expect(payload.db.commitTransaction(transactionID)).rejects.toThrow(
          'the commit failed',
        )
        await payload.db.rollbackTransaction(transactionID)

        await expect(completionOf(deferred)).resolves.toBeNull()
        expect(work).not.toHaveBeenCalled()
      },
    )

    // The connection of a transaction can be lost while its operation is still at work
    // (a server restart, a proxy that drops idle connections). Nothing the transaction
    // wrote is stored then, whatever the adapter makes of the commit.
    it.runIf(adapter === 'postgres')(
      'runs nothing when the connection of the transaction is lost before the commit',
      async () => {
        const logged = vi.spyOn(payload.logger, 'error').mockImplementation(() => {})
        const title = uniqueTitle()
        const ran = vi.fn(() => Promise.resolve())
        const dropped = vi.fn()
        const transactionID = (await payload.db.beginTransaction())!
        await payload.create({ collection: 'posts', data: { title }, req: { transactionID } })
        runAfterCommit(payload, transactionID, ran, dropped)

        // node-postgres reports a lost connection as an `error` event on the client, and
        // an event nobody listens for ends the process. Listening is the host's business
        // (Payload's adapter only does so for idle connections); the test does it here.
        const client = (
          payload.db as unknown as {
            sessions: Record<
              string,
              { db: { session: { client: { on: (event: string, listener: () => void) => void } } } }
            >
          }
        ).sessions[String(transactionID)].db.session.client
        client.on('error', () => {})

        const [{ pid }] = await rawRows(payload, 'SELECT pg_backend_pid() AS pid', transactionID)
        await rawRows(payload, `SELECT pg_terminate_backend(${Number(pid)})`)
        await new Promise((resolve) => setTimeout(resolve, 300))

        const commit = await payload.db.commitTransaction(transactionID).then(
          () => 'resolved',
          () => 'rejected',
        )
        await payload.db.rollbackTransaction(transactionID)

        expect(commit).toBe(commitFailuresSurface() ? 'rejected' : 'resolved')
        expect(ran).not.toHaveBeenCalled()
        expect(dropped).toHaveBeenCalledTimes(1)
        expect(await isStored(payload, title)).toBe(false)
        if (!commitFailuresSurface()) {
          // The adapter reports nothing, so the library does.
          expect(logged).toHaveBeenCalledTimes(1)
        }
      },
    )

    // Payload rolls the whole transaction back when an operation on it fails, also when
    // that operation was a nested one whose error the caller caught. The outer operation
    // then "commits" a transaction that is gone and returns a document that was never
    // stored.
    it('runs the work only if the operation was really stored, when a hook swallowed a failed write', async () => {
      const key = uniqueTitle()
      const title = uniqueTitle()
      await payload.create({ collection: 'tasks', data: { key } })
      const ran = vi.fn(() => Promise.resolve())
      const dropped = vi.fn()
      let swallowed = 0
      hooks.first = async ({ req }) => {
        runAfterCommit(payload, (await getTransactionID(payload, req))!, ran, dropped)
        try {
          await payload.create({ collection: 'tasks', data: { key }, req })
        } catch {
          swallowed += 1
        }
      }

      // Whether the operation itself reports the loss is up to Payload and the database.
      await payload.create({ collection: 'posts', data: { title } }).catch(() => undefined)

      expect(swallowed).toBe(1)
      expect(await isStored(payload, title)).toBe(false)
      expect(ran).not.toHaveBeenCalled()
      expect(dropped).toHaveBeenCalledTimes(1)
    })

    // A statement that fails inside a Postgres transaction leaves it unable to commit:
    // Postgres answers the COMMIT with a rollback and no error, so the adapter's commit
    // resolves. Here the statement is one host code sent around Payload and this library
    // and whose failure it caught. SQLite undoes only the failed statement.
    it.runIf(adapter !== 'mongodb')(
      'runs the work only if the operation was really stored, when a hook swallowed a failed statement',
      async () => {
        const logged = vi.spyOn(payload.logger, 'error').mockImplementation(() => {})
        const title = uniqueTitle()
        const ran = vi.fn(() => Promise.resolve())
        const dropped = vi.fn()
        let swallowed = 0
        hooks.first = async ({ req }) => {
          const transactionID = (await getTransactionID(payload, req))!
          runAfterCommit(payload, transactionID, ran, dropped)
          try {
            await rawRows(payload, 'SELECT "no_such_column" FROM "posts"', transactionID)
          } catch {
            swallowed += 1
          }
        }

        await payload.create({ collection: 'posts', data: { title } })

        expect(swallowed).toBe(1)
        const stored = await isStored(payload, title)
        expect(stored).toBe(adapter === 'sqlite')
        expect(ran).toHaveBeenCalledTimes(stored ? 1 : 0)
        expect(dropped).toHaveBeenCalledTimes(stored ? 0 : 1)
        if (!stored) {
          expect(logged).toHaveBeenCalledTimes(1)
          expect(logged.mock.calls[0][1]).toMatch(/could not be committed/)
        }
      },
    )
  })

  describe('deferUntilCommitted', () => {
    it('does not defer, and does not call the work, without a request in an open transaction', async () => {
      const work = vi.fn(() => Promise.resolve('done'))
      const plain = await createLocalReq({}, payload)
      const withPlaceholder = await createLocalReq({}, payload)
      withPlaceholder.transactionID = {} as never
      const withEndedTransaction = await createLocalReq({}, payload)
      withEndedTransaction.transactionID = '1b0c0e1e-0000-4000-8000-000000000000'

      expect(await deferUntilCommitted(payload, undefined, work)).toEqual({
        status: 'no-transaction',
      })
      expect(await deferUntilCommitted(payload, plain, work)).toEqual({ status: 'no-transaction' })
      expect(await deferUntilCommitted(payload, withPlaceholder, work)).toEqual({
        status: 'no-transaction',
      })
      expect(await deferUntilCommitted(payload, withEndedTransaction, work)).toEqual({
        status: 'transaction-ended',
      })
      expect(work).not.toHaveBeenCalled()
    })

    it('resolves completion to what the work returned, after the commit', async () => {
      const title = uniqueTitle()
      const req = await createLocalReq({}, payload)
      const transactionID = (await payload.db.beginTransaction())!
      req.transactionID = transactionID
      await payload.create({ collection: 'posts', data: { title }, req })

      const seenByWork: Array<{ stored: boolean; transactionID: unknown }> = []
      const deferred = await deferUntilCommitted(payload, req, async (workReq) => {
        // The work's request is outside the transaction, and an operation given it
        // reads committed data on a transaction of its own.
        const { docs } = await payload.find({
          collection: 'posts',
          req: workReq,
          where: { title: { equals: title } },
        })
        seenByWork.push({ stored: docs.length === 1, transactionID: workReq.transactionID })
        return 'done'
      })

      expect(deferred.status).toBe('deferred')
      expect(seenByWork).toEqual([])
      await payload.db.commitTransaction(transactionID)

      await expect(completionOf(deferred)).resolves.toBe('done')
      expect(seenByWork).toHaveLength(1)
      expect(seenByWork[0].stored).toBe(true)
      // The original request keeps its own transaction slot.
      expect(req.transactionID).toBe(transactionID)
    })

    it('resolves completion to null, without calling the work, when the transaction is rolled back', async () => {
      const work = vi.fn(() => Promise.resolve('done'))
      const req = await createLocalReq({}, payload)
      const transactionID = (await payload.db.beginTransaction())!
      req.transactionID = transactionID

      const deferred = await deferUntilCommitted(payload, req, work)
      await payload.db.rollbackTransaction(transactionID)

      await expect(completionOf(deferred)).resolves.toBeNull()
      expect(work).not.toHaveBeenCalled()
    })

    it('rejects completion with the error of the work, and logs it', async () => {
      const logged = vi.spyOn(payload.logger, 'error').mockImplementation(() => {})
      const req = await createLocalReq({}, payload)
      const transactionID = (await payload.db.beginTransaction())!
      req.transactionID = transactionID

      const deferred = await deferUntilCommitted(payload, req, () =>
        Promise.reject(new Error('step failed')),
      )
      await payload.db.commitTransaction(transactionID)

      await expect(completionOf(deferred)).rejects.toThrow('step failed')
      expect(logged).toHaveBeenCalledTimes(1)
    })

    it('defers work started from a hook until the operation has committed', async () => {
      const title = uniqueTitle()
      const outcomes: Array<Promise<boolean | null>> = []
      hooks.first = async ({ req }) => {
        const deferred = await deferUntilCommitted(payload, req, () => isStored(payload, title))
        outcomes.push(completionOf(deferred))
      }

      await payload.create({ collection: 'posts', data: { title } })

      expect(await Promise.all(outcomes)).toEqual([true])
    })
  })

  describe('withoutTransaction', () => {
    it('gives a view with a transaction slot of its own and everything else shared', async () => {
      const req = await createLocalReq({}, payload)
      const transactionID = (await payload.db.beginTransaction())!
      req.transactionID = transactionID

      const view = withoutTransaction(req)
      expect(view.transactionID).toBeUndefined()
      expect(await getTransactionID(payload, view)).toBeUndefined()

      view.transactionID = 'transaction-of-the-view'
      view.context.shared = true
      expect(req.transactionID).toBe(transactionID)
      expect(await getTransactionID(payload, req)).toBe(transactionID)
      expect(req.context.shared).toBe(true)
      expect(view.payload).toBe(req.payload)

      await payload.db.rollbackTransaction(transactionID)
    })

    // Payload's data loader writes the transaction of the read it populates for onto
    // the request the loader was created for. A view that shared the original request's
    // loader would hand its transaction to that request.
    it('populates relationships with a data loader of its own', async () => {
      const post = await payload.create({ collection: 'posts', data: { title: uniqueTitle() } })
      await payload.create({ collection: 'articles', data: { post: post.id }, depth: 0 })

      const req = await createLocalReq({}, payload)
      const view = withoutTransaction(req)
      expect(view.payloadDataLoader).toBeDefined()
      expect(view.payloadDataLoader).not.toBe(req.payloadDataLoader)

      // Not an open transaction, so the read itself runs outside one; the loader still
      // records which transaction it was asked to read in.
      view.transactionID = 'transaction-of-the-view'
      const { docs } = await payload.find({
        collection: 'articles',
        depth: 1,
        req: view,
        where: { post: { equals: post.id } },
      })

      expect((docs[0] as unknown as { post?: { id?: unknown } }).post?.id).toEqual(post.id)
      expect(req.transactionID).toBeUndefined()
    })

    // A second write connection would wait for SQLite's single write lock, which the
    // operation's transaction holds until the hook returns.
    it.runIf(adapter !== 'sqlite')(
      'lets a hook write something that outlives the rollback of its operation',
      async () => {
        const title = uniqueTitle()
        hooks.first = async ({ req }) => {
          await payload.create({
            collection: 'tasks',
            data: { note: title },
            req: withoutTransaction(req),
          })
        }
        hooks.second = () => {
          throw new Error('host hook rejected the post')
        }

        await expect(payload.create({ collection: 'posts', data: { title } })).rejects.toThrow(
          'host hook rejected the post',
        )

        expect(await isStored(payload, title)).toBe(false)
        const { docs } = await payload.find({
          collection: 'tasks',
          where: { note: { equals: title } },
        })
        expect(docs).toHaveLength(1)
      },
    )
  })

  // A bundler can load the library twice in one process (Next.js bundles
  // `instrumentation.ts` apart from the app; two plugins can each bundle their own copy).
  // `vi.resetModules()` reproduces that: the next import evaluates the source again,
  // while `payload` itself, an external dependency, stays the one instance.
  describe('two copies of the library in one process', () => {
    it('share the deferred work and wrap the adapter once', async () => {
      vi.resetModules()
      const copy = await import('../src/index.js')
      expect(copy.runAfterCommit).not.toBe(runAfterCommit)

      const order: string[] = []
      const transactionID = (await payload.db.beginTransaction())!
      runAfterCommit(payload, transactionID, () => Promise.resolve(void order.push('first copy')))
      const wrappedCommit = payload.db.commitTransaction
      copy.runAfterCommit(payload, transactionID, () =>
        Promise.resolve(void order.push('second copy')),
      )

      expect(payload.db.commitTransaction).toBe(wrappedCommit)
      await payload.db.commitTransaction(transactionID)
      expect(order).toEqual(['first copy', 'second copy'])
    })
  })
})

describe('deferring on a database without transactions', () => {
  let payload: Payload

  beforeAll(async () => {
    payload = await startPayload({ name: 'after-commit-none', transactions: false })
  })
  afterEach(resetHooks)
  afterAll(() => stopPayload(payload))

  it('finds nothing to wait for in a hook, so the caller runs its work right away', async () => {
    const work = vi.fn(() => Promise.resolve('done'))
    const deferred: unknown[] = []
    hooks.first = async ({ req }) => {
      expect(await getTransactionID(payload, req)).toBeUndefined()
      deferred.push(await deferUntilCommitted(payload, req, work))
    }

    await payload.create({ collection: 'posts', data: { title: uniqueTitle() } })
    // The same on a request that has populated a relationship, whose `transactionID` is
    // an empty object by then.
    const post = await payload.create({ collection: 'posts', data: { title: uniqueTitle() } })
    await payload.create({ collection: 'articles', data: { post: post.id }, depth: 1 })

    expect(deferred).toEqual([
      { status: 'no-transaction' },
      { status: 'no-transaction' },
      { status: 'no-transaction' },
    ])
    expect(work).not.toHaveBeenCalled()
  })
})
