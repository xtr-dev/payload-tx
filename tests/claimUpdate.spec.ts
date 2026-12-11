import type { Payload } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AtomicUpdateUnavailableError, claimUpdate } from '../src/index.js'
import { testAdapterName } from '../src/testing/index.js'
import { rawRows, startPayload, stopPayload, transactionModes } from './helpers/testPayload.js'

const adapter = testAdapterName()
const isSql = adapter !== 'mongodb'

type Task = {
  attempts?: null | number
  firedAt?: null | string
  id: number | string
  locked?: boolean | null
  note?: null | string
  owner?: null | string
  status?: null | string
  updatedAt: string
}

describe.each(transactionModes)('claimUpdate $label', ({ transactions }) => {
  let payload: Payload

  beforeAll(async () => {
    payload = await startPayload({ name: `claim-${transactions}`, transactions })
  })
  afterAll(() => stopPayload(payload))

  const createTask = async (data: Partial<Task> = {}): Promise<Task> =>
    (await payload.create({ collection: 'tasks', data, depth: 0 })) as unknown as Task

  const readTask = async (id: number | string): Promise<Task> =>
    (await payload.findByID({ id, collection: 'tasks', depth: 0 })) as unknown as Task

  it('changes the document when the condition holds, and only then', async () => {
    const task = await createTask({ note: 'keep me', owner: 'nobody', status: 'pending' })

    const first = await claimUpdate(payload, {
      id: task.id,
      collection: 'tasks',
      onlyIf: { status: 'pending' },
      set: { owner: 'worker-1', status: 'running' },
    })
    const second = await claimUpdate(payload, {
      id: task.id,
      collection: 'tasks',
      onlyIf: { status: 'pending' },
      set: { owner: 'worker-2', status: 'running' },
    })

    expect(first).toBe(true)
    expect(second).toBe(false)
    // Fields that were not named keep their value.
    expect(await readTask(task.id)).toMatchObject({
      note: 'keep me',
      owner: 'worker-1',
      status: 'running',
    })
  })

  it('requires every condition to hold', async () => {
    const task = await createTask({ attempts: 2, locked: false, status: 'pending' })

    expect(
      await claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: { attempts: 3, locked: false, status: 'pending' },
        set: { locked: true },
      }),
    ).toBe(false)
    expect((await readTask(task.id)).locked).toBe(false)

    expect(
      await claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: { attempts: 2, locked: false, status: 'pending' },
        set: { attempts: 3, locked: true },
      }),
    ).toBe(true)
    expect(await readTask(task.id)).toMatchObject({ attempts: 3, locked: true, status: 'pending' })
  })

  it('returns false for a document that does not exist', async () => {
    const task = await createTask()
    await payload.delete({ id: task.id, collection: 'tasks' })

    expect(
      await claimUpdate(payload, { id: task.id, collection: 'tasks', set: { status: 'done' } }),
    ).toBe(false)
  })

  it('only requires the document to exist when there is no condition', async () => {
    const task = await createTask({ status: 'pending' })

    expect(
      await claimUpdate(payload, { id: task.id, collection: 'tasks', set: { status: 'done' } }),
    ).toBe(true)
    expect((await readTask(task.id)).status).toBe('done')
  })

  it('matches an empty field with null, and can empty a field', async () => {
    const task = await createTask({ status: 'pending' })
    const firedAt = new Date('2026-03-04T05:06:07.089Z')

    // Never set: on MongoDB the property is not stored at all.
    expect(
      await claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: { firedAt: null, owner: null },
        set: { firedAt },
      }),
    ).toBe(true)
    expect(
      await claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: { firedAt: null },
        set: { firedAt },
      }),
    ).toBe(false)
    expect((await readTask(task.id)).firedAt).toBe(firedAt.toISOString())

    expect(
      await claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: { firedAt },
        set: { firedAt: null },
      }),
    ).toBe(true)
    expect((await readTask(task.id)).firedAt ?? null).toBeNull()
    // Explicitly null now, which the same condition matches as well.
    expect(
      await claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: { firedAt: null },
        set: { owner: 'x' },
      }),
    ).toBe(true)
  })

  it('replaces a date only for the caller that read the current one', async () => {
    const stored = '2026-01-02T03:04:05.678Z'
    const task = await createTask({ firedAt: stored })
    const next = new Date('2026-01-02T04:00:00.000Z')

    expect(
      await claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: { firedAt: new Date('2026-01-02T03:04:05.679Z') },
        set: { firedAt: next },
      }),
    ).toBe(false)
    // The condition may be a Date or text, in any notation of the same moment.
    expect(
      await claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: { firedAt: '2026-01-02T04:04:05.678+01:00' },
        set: { firedAt: next },
      }),
    ).toBe(true)
    expect(
      await claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: { firedAt: stored },
        set: { firedAt: next },
      }),
    ).toBe(false)
    expect((await readTask(task.id)).firedAt).toBe(next.toISOString())
  })

  // SQLite keeps a date as the text Payload was given, which need not be the notation
  // `Date.prototype.toISOString` produces: no milliseconds, a date without a time, another
  // UTC offset. The condition is about the moment, not about how it was spelled.
  it.each([
    '2026-01-02T03:04:05Z',
    '2026-01-02',
    '2026-01-02T03:04:05.678+01:00',
    '2026-01-02T03:04:05.678Z',
  ])('matches a date that was stored as %s', async (given) => {
    const task = await createTask({ firedAt: given })
    const moment = new Date(given)
    const readBack = (await readTask(task.id)).firedAt!
    expect(new Date(readBack).getTime()).toBe(moment.getTime())

    expect(
      await claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: { firedAt: new Date(moment.getTime() + 1) },
        set: { note: 'wrong moment' },
      }),
    ).toBe(false)
    // As a Date, as the text that was stored, and as the text Payload reads back.
    for (const [index, firedAt] of [moment, given, readBack].entries()) {
      expect(
        await claimUpdate(payload, {
          id: task.id,
          collection: 'tasks',
          onlyIf: { firedAt, note: index === 0 ? null : `matched ${index - 1}` },
          set: { note: `matched ${index}` },
        }),
      ).toBe(true)
    }
    expect((await readTask(task.id)).note).toBe('matched 2')
  })

  it('writes text as it is given, whatever characters it holds', async () => {
    const awkward = `O'Brien \\ "quoted" -- ; DROP TABLE tasks; 'x' \\' $1 %s`
    const task = await createTask({ owner: 'plain' })

    expect(
      await claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: { owner: 'plain' },
        set: { owner: awkward },
      }),
    ).toBe(true)
    expect((await readTask(task.id)).owner).toBe(awkward)
    expect(
      await claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: { owner: awkward },
        set: { note: 'matched' },
      }),
    ).toBe(true)
    expect((await readTask(task.id)).note).toBe('matched')
  })

  it('moves updatedAt like any other write, unless it is given a value', async () => {
    const task = await createTask({ status: 'pending' })
    const before = new Date(task.updatedAt).getTime()
    await new Promise((resolve) => setTimeout(resolve, 20))

    await claimUpdate(payload, { id: task.id, collection: 'tasks', set: { status: 'running' } })
    const afterClaim = new Date((await readTask(task.id)).updatedAt).getTime()
    expect(afterClaim).toBeGreaterThan(before)

    const fixed = new Date('2020-02-02T02:02:02.020Z')
    await claimUpdate(payload, {
      id: task.id,
      collection: 'tasks',
      set: { status: 'done', updatedAt: fixed },
    })
    expect((await readTask(task.id)).updatedAt).toBe(fixed.toISOString())
  })

  it('lets exactly one of several simultaneous callers win', async () => {
    const task = await createTask({ status: 'pending' })
    const callers = Array.from({ length: 12 }, (_, index) => `worker-${index}`)

    const results = await Promise.all(
      callers.map((owner) =>
        claimUpdate(payload, {
          id: task.id,
          collection: 'tasks',
          onlyIf: { status: 'pending' },
          set: { owner, status: 'running' },
        }),
      ),
    )

    const winners = callers.filter((_, index) => results[index])
    expect(winners).toHaveLength(1)
    expect(await readTask(task.id)).toMatchObject({ owner: winners[0], status: 'running' })
  })

  it('finds a collection whose table has a custom name, and one without timestamps', async () => {
    const thing = await payload.create({ collection: 'renamed-things', data: { state: 'new' } })

    expect(
      await claimUpdate(payload, {
        id: thing.id,
        collection: 'renamed-things',
        onlyIf: { state: 'new' },
        set: { state: 'taken' },
      }),
    ).toBe(true)
    expect(
      await claimUpdate(payload, {
        id: thing.id,
        collection: 'renamed-things',
        onlyIf: { state: 'new' },
        set: { state: 'taken' },
      }),
    ).toBe(false)
    expect((await payload.findByID({ id: thing.id, collection: 'renamed-things' })).state).toBe(
      'taken',
    )
  })

  it.runIf(transactions)('joins the transaction of the request it is given', async () => {
    const committed = await createTask({ status: 'pending' })

    const transactionID = (await payload.db.beginTransaction())!
    const req = { transactionID }
    // Created inside the transaction: only a statement that joins it can see this task,
    // and on Postgres a statement outside it would wait for the row lock taken below.
    const uncommitted = (await payload.create({
      collection: 'tasks',
      data: { status: 'pending' },
      req,
    })) as unknown as Task
    await payload.update({
      id: committed.id,
      collection: 'tasks',
      data: { note: 'locked by the transaction' },
      req,
    })

    expect(
      await claimUpdate(payload, {
        id: uncommitted.id,
        collection: 'tasks',
        onlyIf: { status: 'pending' },
        req,
        set: { status: 'running' },
      }),
    ).toBe(true)
    expect(
      await claimUpdate(payload, {
        id: committed.id,
        collection: 'tasks',
        onlyIf: { status: 'pending' },
        req,
        set: { status: 'running' },
      }),
    ).toBe(true)
    // Visible to the transaction itself.
    expect(
      ((await payload.findByID({ id: committed.id, collection: 'tasks', req })) as unknown as Task)
        .status,
    ).toBe('running')

    await payload.db.rollbackTransaction(transactionID)

    // The claim was part of the transaction, so the rollback undid it.
    expect((await readTask(committed.id)).status).toBe('pending')
    expect(
      await claimUpdate(payload, {
        id: committed.id,
        collection: 'tasks',
        onlyIf: { status: 'pending' },
        set: { status: 'running' },
      }),
    ).toBe(true)
  })

  it.runIf(transactions)('keeps a claim made in a transaction that commits', async () => {
    const task = await createTask({ status: 'pending' })
    const transactionID = (await payload.db.beginTransaction())!

    expect(
      await claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: { status: 'pending' },
        req: { transactionID },
        set: { status: 'running' },
      }),
    ).toBe(true)
    await payload.db.commitTransaction(transactionID)

    expect((await readTask(task.id)).status).toBe('running')
  })

  // Two transactions that claim the same document cannot both hold it. Postgres makes
  // the second wait for the first and then re-checks the condition; MongoDB refuses the
  // second with a write conflict straight away. Either way only one caller is told it
  // won. SQLite allows one writing transaction per database at a time, so the second
  // would wait for the first to end, which this test only does afterwards.
  it.runIf(transactions && adapter !== 'sqlite')(
    'lets one of two transactions win a claim on the same document',
    async () => {
      const task = await createTask({ status: 'pending' })
      const claimIn = (transactionID: number | string, owner: string) =>
        claimUpdate(payload, {
          id: task.id,
          collection: 'tasks',
          onlyIf: { status: 'pending' },
          req: { transactionID },
          set: { owner, status: 'running' },
        })
      const first = (await payload.db.beginTransaction())!
      const second = (await payload.db.beginTransaction())!

      expect(await claimIn(first, 'first')).toBe(true)
      const outcomeOfSecond = claimIn(second, 'second').then(
        (won) => (won ? 'won' : 'lost'),
        () => 'refused',
      )
      // Give the second claim time to reach the database before the first commits.
      await new Promise((resolve) => setTimeout(resolve, 200))
      await payload.db.commitTransaction(first)

      expect(await outcomeOfSecond).toBe(adapter === 'postgres' ? 'lost' : 'refused')
      await payload.db.rollbackTransaction(second)
      expect(await readTask(task.id)).toMatchObject({ owner: 'first', status: 'running' })
    },
  )

  it('commits on its own when the request carries something that is not an open transaction', async () => {
    const task = await createTask({ status: 'pending' })

    for (const [index, transactionID] of [
      {},
      Promise.resolve(null),
      'ended-transaction',
    ].entries()) {
      expect(
        await claimUpdate(payload, {
          id: task.id,
          collection: 'tasks',
          onlyIf: { attempts: index === 0 ? null : index },
          req: { transactionID: transactionID as never },
          set: { attempts: index + 1 },
        }),
      ).toBe(true)
    }
    expect((await readTask(task.id)).attempts).toBe(3)
  })

  it('refuses fields and values it cannot handle the same way on every adapter', async () => {
    const task = await createTask()
    const claim = (set: Record<string, unknown>, onlyIf: Record<string, unknown> = {}) =>
      claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: onlyIf as never,
        set: set as never,
      })

    await expect(claim({})).rejects.toThrow(/at least one field/)
    await expect(claim({ missing: 1 })).rejects.toThrow(/no top-level field "missing"/)
    await expect(claim({ status: 'done' }, { count: 1 })).rejects.toThrow(
      /no top-level field "count"/,
    )
    await expect(claim({ title: 'localized' })).rejects.toThrow(/cannot be used/)
    await expect(claim({ labels: 'many' })).rejects.toThrow(/cannot be used/)
    await expect(claim({ details: 'group' })).rejects.toThrow(/cannot be used/)
    await expect(claim({ post: 1 })).rejects.toThrow(/cannot be used/)
    await expect(claim({ id: 5 })).rejects.toThrow(/cannot be used|no top-level field/)
    await expect(claim({ attempts: '3' })).rejects.toThrow(/takes a finite number/)
    await expect(claim({ attempts: Number.NaN })).rejects.toThrow(/takes a finite number/)
    await expect(claim({ locked: 'yes' })).rejects.toThrow(/takes a boolean/)
    await expect(claim({ status: 1 })).rejects.toThrow(/takes a string/)
    await expect(claim({ firedAt: 'not a date' })).rejects.toThrow(/takes a Date/)
    // A value outside a select's options is refused by Postgres (the column is an enum)
    // and taken without complaint by SQLite and MongoDB.
    await expect(claim({ status: 'bogus' })).rejects.toThrow(/takes one of its options/)
    await expect(claim({ note: 'x' }, { status: 'bogus' })).rejects.toThrow(
      /takes one of its options/,
    )
    await expect(claim({ status: 'done' }, { status: undefined })).rejects.toThrow(/takes a string/)
    await expect(
      claimUpdate(payload, {
        id: task.id,
        collection: 'no-such-collection',
        set: { status: 'done' },
      }),
    ).rejects.toThrow(/unknown collection/)

    expect((await readTask(task.id)).status).toBe('pending')
  })

  it('finds a document by a text id, whatever characters it holds', async () => {
    const ids = [
      'plain',
      'a.b',
      'user@example.com',
      'has space',
      'ünï',
      "o'brien",
      'a/b:c',
      'back\\slash',
      "1' OR '1'='1",
    ]
    for (const id of ids) {
      await payload.create({ collection: 'customs', data: { id, state: 'new' } })
    }

    for (const id of ids) {
      const claim = () =>
        claimUpdate(payload, {
          id,
          collection: 'customs',
          onlyIf: { state: 'new' },
          set: { state: `taken by ${id}` },
        })
      expect(await claim()).toBe(true)
      expect(await claim()).toBe(false)
    }
    // Each claim changed its own document and no other.
    for (const id of ids) {
      expect((await payload.findByID({ id, collection: 'customs' })).state).toBe(`taken by ${id}`)
    }
  })

  // The same id reaches a caller as a number or as text depending on where it came from
  // (a document, a URL, a job's input), and the databases disagree on what a comparison
  // across the two does: Postgres refuses it, SQLite and MongoDB find nothing.
  it('takes an id as number or text, and finds nothing for one the collection cannot have', async () => {
    const task = await createTask({ status: 'pending' })
    const claim = (id: unknown, collection = 'tasks') =>
      claimUpdate(payload, {
        id: id as number | string,
        collection,
        set: collection === 'tasks' ? { note: 'claimed' } : { state: 'claimed' },
      })

    expect(await claim(String(task.id))).toBe(true)
    for (const id of ['nope', '', "1' OR '1'='1", `\\' OR 1=1 --`, '1.5', '1e3', ' 1', -1, 1.5]) {
      expect(await claim(id)).toBe(false)
    }

    // A collection with text ids is asked for the text of a number.
    await payload.create({ collection: 'customs', data: { id: '12345', state: 'new' } })
    expect(await claim(12345, 'customs')).toBe(true)
    expect(await claim(54321, 'customs')).toBe(false)
    expect((await payload.findByID({ id: '12345', collection: 'customs' })).state).toBe('claimed')

    await expect(claim(undefined)).rejects.toThrow(/id must be a number or a string/)
    await expect(claim(null)).rejects.toThrow(/id must be a number or a string/)
    await expect(claim({})).rejects.toThrow(/id must be a number or a string/)
    await expect(claim(Number.NaN)).rejects.toThrow(/id must be a number or a string/)
  })

  // Lock timeouts, deadlocks and serialization failures are part of normal operation on
  // Postgres. A caller that catches one must still have a transaction it can commit.
  it.runIf(transactions && adapter === 'postgres')(
    'leaves the transaction usable when a claim in it fails on a lock and the caller catches that',
    async () => {
      const contested = await createTask({ status: 'pending' })
      const holder = (await payload.db.beginTransaction())!
      await payload.update({
        id: contested.id,
        collection: 'tasks',
        data: { note: 'locked by the holder' },
        req: { transactionID: holder },
      })

      const transactionID = (await payload.db.beginTransaction())!
      const req = { transactionID }
      const own = (await payload.create({
        collection: 'tasks',
        data: { status: 'pending' },
        req,
      })) as unknown as Task
      // Applies to this transaction only, so the test does not wait out the full timeout.
      await rawRows(payload, `SET LOCAL lock_timeout = '300ms'`, transactionID)

      const error = await claimUpdate(payload, {
        id: contested.id,
        collection: 'tasks',
        onlyIf: { status: 'pending' },
        req,
        set: { status: 'running' },
      }).then(
        () => undefined,
        (thrown: unknown) => thrown as { cause?: { code?: string } } & Error,
      )
      // lock_not_available
      expect(error?.cause?.code).toBe('55P03')
      expect(error!.message).toMatch(/lock timeout/)
      expect(error!.message).not.toMatch(/UPDATE|running/)

      expect(
        await claimUpdate(payload, {
          id: own.id,
          collection: 'tasks',
          onlyIf: { status: 'pending' },
          req,
          set: { status: 'running' },
        }),
      ).toBe(true)
      await payload.db.commitTransaction(transactionID)
      await payload.db.rollbackTransaction(holder)

      expect((await readTask(own.id)).status).toBe('running')
      expect((await readTask(contested.id)).status).toBe('pending')
    },
  )

  // Payload reads and updates a document with drafts through its latest version, not
  // through the row a claim changes. A claim that went through would report success, stay
  // invisible to a read with `draft: true`, and be overwritten with the old value by the
  // next `payload.update`.
  it('refuses a collection with drafts before anything is written', async () => {
    const document = await payload.create({
      collection: 'drafted',
      data: { _status: 'published', state: 'pending' },
    })

    const claim = claimUpdate(payload, {
      id: document.id,
      collection: 'drafted',
      onlyIf: { state: 'pending' },
      set: { state: 'running' },
    })

    await expect(claim).rejects.toThrow(
      'claimUpdate: collection "drafted" has drafts enabled (versions.drafts)',
    )
    // Not the error that tells a caller to fall back to a read followed by a write: that
    // write would go through Payload and work, and hide that the claim is not atomic.
    await expect(claim).rejects.not.toBeInstanceOf(AtomicUpdateUnavailableError)
    const stored = await payload.findByID({ id: document.id, collection: 'drafted' })
    expect(stored.state).toBe('pending')

    // The refusal is about the collection, so it does not depend on the document existing.
    await expect(
      claimUpdate(payload, { id: 'no-such-id', collection: 'drafted', set: { state: 'running' } }),
    ).rejects.toThrow('has drafts enabled')
  })

  // Without drafts, versions are history only: Payload reads and updates the document's
  // own row, so a claim is seen by every read and survives later updates. All it leaves
  // out is a version of its own.
  it('works on a collection with versions but no drafts, and creates no version', async () => {
    const document = await payload.create({
      collection: 'versioned',
      data: { note: 'first', state: 'pending' },
    })
    const countVersions = async () =>
      (
        await payload.findVersions({
          collection: 'versioned',
          limit: 1,
          where: { parent: { equals: document.id } },
        })
      ).totalDocs
    const versionsBefore = await countVersions()

    expect(
      await claimUpdate(payload, {
        id: document.id,
        collection: 'versioned',
        onlyIf: { state: 'pending' },
        set: { state: 'running' },
      }),
    ).toBe(true)
    expect(await countVersions()).toBe(versionsBefore)
    expect(
      (await payload.findByID({ id: document.id, collection: 'versioned', draft: true })).state,
    ).toBe('running')

    // An update of another field starts from the claimed value and keeps it, in the
    // document and in the version the update creates.
    const updated = await payload.update({
      id: document.id,
      collection: 'versioned',
      data: { note: 'second' },
    })
    expect(updated).toMatchObject({ note: 'second', state: 'running' })
    expect((await payload.findByID({ id: document.id, collection: 'versioned' })).state).toBe(
      'running',
    )
    const { docs: versions } = await payload.findVersions({
      collection: 'versioned',
      sort: '-createdAt',
      where: { parent: { equals: document.id } },
    })
    expect(versions).toHaveLength(versionsBefore + 1)
    expect(versions[0].version).toMatchObject({ note: 'second', state: 'running' })
  })

  it('says so when the adapter gives it no atomic statement', async () => {
    const unknownAdapter = { ...payload, db: { name: 'some-other-adapter' } } as unknown as Payload
    await expect(
      claimUpdate(unknownAdapter, { id: 1, collection: 'tasks', set: { status: 'done' } }),
    ).rejects.toBeInstanceOf(AtomicUpdateUnavailableError)
  })

  // The table and its columns come from the Drizzle adapter's `tableNameMap` and `tables`,
  // which are not public API. Without them there is no statement, and saying so beats
  // guessing a table name.
  it.runIf(isSql)('says so when the adapter no longer exposes the table or column', async () => {
    const db = payload.db as unknown as {
      tableNameMap: Map<string, string>
      tables: Record<string, unknown>
    }
    const withoutTable = {
      ...payload,
      db: { ...db, tableNameMap: new Map<string, string>() },
    } as unknown as Payload
    await expect(
      claimUpdate(withoutTable, { id: 1, collection: 'tasks', set: { status: 'done' } }),
    ).rejects.toBeInstanceOf(AtomicUpdateUnavailableError)

    const tableName = db.tableNameMap.get('tasks')!
    const { status: _status, ...otherColumns } = db.tables[tableName] as Record<string, unknown>
    const withoutColumn = {
      ...payload,
      db: { ...db, tables: { ...db.tables, [tableName]: otherColumns } },
    } as unknown as Payload
    await expect(
      claimUpdate(withoutColumn, { id: 1, collection: 'tasks', set: { status: 'done' } }),
    ).rejects.toBeInstanceOf(AtomicUpdateUnavailableError)
  })
})

// A Postgres schema other than the default one has to be named in the statement.
describe.runIf(adapter === 'postgres')('claimUpdate in a custom Postgres schema', () => {
  let payload: Payload

  beforeAll(async () => {
    payload = await startPayload({ name: 'claim-schema', postgres: { schemaName: 'tenant_a' } })
  })
  afterAll(() => stopPayload(payload))

  it('updates the table in that schema', async () => {
    const task = await payload.create({ collection: 'tasks', data: { status: 'pending' } })
    const claim = () =>
      claimUpdate(payload, {
        id: task.id,
        collection: 'tasks',
        onlyIf: { status: 'pending' },
        set: { status: 'running' },
      })

    expect(await claim()).toBe(true)
    expect(await claim()).toBe(false)
    expect((await payload.findByID({ id: task.id, collection: 'tasks' })).status).toBe('running')
  })
})

// With `idType: 'uuid'` the id column only takes UUIDs, and Postgres refuses to compare
// it with any other text.
describe.runIf(adapter === 'postgres')('claimUpdate on a Postgres database with UUID ids', () => {
  let payload: Payload

  beforeAll(async () => {
    payload = await startPayload({ name: 'claim-uuid', postgres: { idType: 'uuid' } })
  })
  afterAll(() => stopPayload(payload))

  it('finds a document by its UUID and nothing for text that is not one', async () => {
    const task = await payload.create({ collection: 'tasks', data: { status: 'pending' } })
    const claim = (id: number | string) =>
      claimUpdate(payload, { id, collection: 'tasks', set: { status: 'running' } })

    expect(typeof task.id).toBe('string')
    expect(await claim('not-a-uuid')).toBe(false)
    expect(await claim(42)).toBe(false)
    expect(await claim('1b0c0e1e-0000-4000-8000-000000000000')).toBe(false)
    expect(await claim(String(task.id).toUpperCase())).toBe(true)
  })
})
