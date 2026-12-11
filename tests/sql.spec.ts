import type { Payload } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  claimUpdate,
  executeSqlUpdate,
  resolveSqlTable,
  sqlIdentifier,
  sqlIdLiteral,
  sqlLiteral,
  toSnakeCase,
} from '../src/index.js'
import { testAdapterName } from '../src/testing/index.js'
import { rawRows, startPayload, stopPayload, transactionModes } from './helpers/testPayload.js'

const adapter = testAdapterName()
const isSql = adapter !== 'mongodb'

// The literal helpers only read which database the adapter talks to.
const postgres = { db: { name: 'postgres' } } as unknown as Payload
const sqlite = { db: { name: 'sqlite' } } as unknown as Payload

describe('SQL text helpers', () => {
  it('derives the names Payload gives tables and columns', () => {
    expect(toSnakeCase('workflow-runs')).toBe('workflow_runs')
    expect(toSnakeCase('workflowRuns')).toBe('workflow_runs')
    expect(toSnakeCase('inventoryReduced')).toBe('inventory_reduced')
    expect(toSnakeCase('tasks')).toBe('tasks')
  })

  it('quotes identifiers', () => {
    expect(sqlIdentifier('status')).toBe('"status"')
    expect(sqlIdentifier('odd"name')).toBe('"odd""name"')
    expect(() => sqlIdentifier('nul\0')).toThrow(/NUL/)
  })

  it.each([
    ['postgres', postgres],
    ['sqlite', sqlite],
  ])('writes values as literals for %s', (_name, dialect) => {
    expect(sqlLiteral(dialect, null)).toBe('NULL')
    expect(sqlLiteral(dialect, true)).toBe('TRUE')
    expect(sqlLiteral(dialect, false)).toBe('FALSE')
    expect(sqlLiteral(dialect, 3.5)).toBe('3.5')
    expect(sqlLiteral(dialect, 0)).toBe('0')
    expect(sqlLiteral(dialect, new Date('2026-01-02T03:04:05.678Z'))).toBe(
      "'2026-01-02T03:04:05.678Z'",
    )
    expect(sqlLiteral(dialect, "O'Brien")).toBe("'O''Brien'")
    expect(() => sqlLiteral(dialect, Number.POSITIVE_INFINITY)).toThrow(/finite number/)
    expect(() => sqlLiteral(dialect, new Date('nope'))).toThrow(/valid date/)
    expect(() => sqlLiteral(dialect, 'nul\0')).toThrow(/NUL/)
    expect(() => sqlLiteral(dialect, undefined as never)).toThrow(/Cannot write/)
    expect(() => sqlLiteral(dialect, {} as never)).toThrow(/Cannot write/)
  })

  // Directly after a minus sign a bare negative number would start an SQL comment
  // (`"stock"--1`), which hides the rest of the statement, its WHERE clause included.
  it('writes negative numbers so that they cannot start a comment', () => {
    for (const dialect of [postgres, sqlite]) {
      expect(sqlLiteral(dialect, -1)).toBe('(-1)')
      expect(sqlLiteral(dialect, -3.5)).toBe('(-3.5)')
      expect(sqlLiteral(dialect, -1e-7)).toBe('(-1e-7)')
      expect(sqlLiteral(dialect, -0)).toBe('0')
      expect(sqlIdLiteral(dialect, -7)).toBe('(-7)')
    }
  })

  // Postgres reads a backslash in an ordinary literal as an escape character when
  // `standard_conforming_strings` is off, so `\'` would not end the literal. The escape
  // form reads the same under either setting. SQLite has no such form and no such setting.
  it('writes backslashes in a form that does not depend on the server settings', () => {
    expect(sqlLiteral(sqlite, 'back\\slash')).toBe("'back\\slash'")
    expect(sqlLiteral(sqlite, "\\' OR 1=1 --")).toBe("'\\'' OR 1=1 --'")
    expect(sqlLiteral(postgres, 'back\\slash')).toBe(" E'back\\\\slash'")
    expect(sqlLiteral(postgres, "\\' OR 1=1 --")).toBe(" E'\\\\'' OR 1=1 --'")
    expect(sqlLiteral(postgres, 'trailing\\')).toBe(" E'trailing\\\\'")
    expect(sqlIdLiteral(postgres, "a\\'b")).toBe(" E'a\\\\''b'")
  })

  it('writes ids as literals', () => {
    for (const dialect of [postgres, sqlite]) {
      expect(sqlIdLiteral(dialect, 42)).toBe('42')
      expect(sqlIdLiteral(dialect, '42')).toBe("'42'")
      expect(sqlIdLiteral(dialect, '1b0c0e1e-0000-4000-8000-000000000000')).toBe(
        "'1b0c0e1e-0000-4000-8000-000000000000'",
      )
      expect(sqlIdLiteral(dialect, 'user@example.com')).toBe("'user@example.com'")
      expect(sqlIdLiteral(dialect, "1' OR '1'='1")).toBe("'1'' OR ''1''=''1'")
      expect(() => sqlIdLiteral(dialect, Number.NaN)).toThrow(/finite number/)
      expect(() => sqlIdLiteral(dialect, {} as never)).toThrow(/number or a string/)
      expect(() => sqlIdLiteral(dialect, null as never)).toThrow(/number or a string/)
    }
  })

  it('refuses to write a literal for a database it does not know', () => {
    const mongodb = { db: { name: 'mongoose' } } as unknown as Payload
    expect(() => sqlLiteral(mongodb, 'text')).toThrow(/not one of Payload's Drizzle adapters/)
    expect(() => sqlIdLiteral(mongodb, 1)).toThrow(/not one of Payload's Drizzle adapters/)
    expect(() => sqlLiteral('text' as never, undefined as never)).toThrow(
      /first argument must be the Payload instance/,
    )
  })
})

describe.each(transactionModes)('SQL statements $label', ({ transactions }) => {
  let payload: Payload

  beforeAll(async () => {
    payload = await startPayload({ name: `sql-${transactions}`, transactions })
  })
  afterAll(() => stopPayload(payload))

  const attemptsOf = async (id: number | string) =>
    (
      (await payload.findByID({ id, collection: 'tasks', depth: 0 })) as {
        attempts?: null | number
      }
    ).attempts

  // `resolveSqlTable` reads the Drizzle adapter's `drizzle`, `execute`, `tableNameMap`,
  // `tables` and `schemaName`, none of which is public API. A release that renames one
  // makes it return undefined, which this test turns into a failure.
  it.runIf(isSql)('resolves the table of a collection and checks its columns', () => {
    expect(resolveSqlTable(payload, 'tasks')).toBe('"tasks"')
    expect(
      resolveSqlTable(payload, toSnakeCase('tasks'), ['id', 'status', 'fired_at', 'updated_at']),
    ).toBe('"tasks"')
    // A group's field is a column of the collection's own table.
    expect(resolveSqlTable(payload, 'tasks', ['details_count'])).toBe('"tasks"')
    // A custom `dbName` is found under the default name.
    expect(resolveSqlTable(payload, toSnakeCase('renamed-things'), ['state'])).toBe(
      '"custom_things"',
    )
    // A text field with `hasMany` and a localized field live in other tables.
    expect(resolveSqlTable(payload, 'tasks', ['labels'])).toBeUndefined()
    expect(resolveSqlTable(payload, 'tasks', ['title'])).toBeUndefined()
    expect(resolveSqlTable(payload, 'tasks', ['no_such_column'])).toBeUndefined()
    expect(resolveSqlTable(payload, 'no_such_table')).toBeUndefined()
  })

  it.runIf(!isSql)('has no SQL table on MongoDB', async () => {
    expect(resolveSqlTable(payload, 'tasks')).toBeUndefined()
    await expect(
      executeSqlUpdate(payload, undefined, 'UPDATE "tasks" SET "attempts" = 1 RETURNING "id"'),
    ).rejects.toThrow(/cannot run raw SQL/)
  })

  it.runIf(isSql)(
    'runs a conditional counter statement and tells whether a row changed',
    async () => {
      const task = await payload.create({ collection: 'tasks', data: { attempts: 2 } })
      const table = resolveSqlTable(payload, 'tasks', ['id', 'attempts'])!
      const take = (units: number) =>
        executeSqlUpdate(
          payload,
          undefined,
          `UPDATE ${table} SET ${sqlIdentifier('attempts')} = "attempts" - ${sqlLiteral(payload, units)} WHERE "id" = ${sqlIdLiteral(payload, task.id)} AND "attempts" >= ${sqlLiteral(payload, units)} RETURNING "id"`,
        )

      // Three callers each take one of the two units that are left.
      const results = await Promise.all([take(1), take(1), take(1)])

      expect(results.filter(Boolean)).toHaveLength(2)
      expect(await attemptsOf(task.id)).toBe(0)
      expect(await take(1)).toBe(false)
    },
  )

  it.runIf(isSql && transactions)(
    'runs the statement in the transaction of the request',
    async () => {
      const table = resolveSqlTable(payload, 'tasks', ['id', 'attempts'])!
      const transactionID = (await payload.db.beginTransaction())!
      const req = { transactionID }
      // Only visible inside the transaction until it commits.
      const task = await payload.create({ collection: 'tasks', data: { attempts: 1 }, req })
      const increment = `UPDATE ${table} SET "attempts" = "attempts" + 1 WHERE "id" = ${sqlIdLiteral(payload, task.id)} RETURNING "id"`

      expect(await executeSqlUpdate(payload, req, increment)).toBe(true)
      // On SQLite a statement outside the transaction would wait for the database's
      // single write lock, which the open transaction holds.
      if (adapter === 'postgres') {
        expect(await executeSqlUpdate(payload, undefined, increment)).toBe(false)
      }

      await payload.db.commitTransaction(transactionID)
      expect(await attemptsOf(task.id)).toBe(2)

      const rolledBackID = (await payload.db.beginTransaction())!
      expect(await executeSqlUpdate(payload, { transactionID: rolledBackID }, increment)).toBe(true)
      await payload.db.rollbackTransaction(rolledBackID)
      expect(await attemptsOf(task.id)).toBe(2)
    },
  )

  it.runIf(isSql)('keeps a negative number after a minus sign inside the statement', async () => {
    const task = await payload.create({ collection: 'tasks', data: { attempts: 10 } })
    const other = await payload.create({ collection: 'tasks', data: { attempts: 10 } })
    const table = resolveSqlTable(payload, 'tasks', ['id', 'attempts'])!

    // No space after the minus sign: a bare `-1` would make it `--1`, a comment that
    // swallows the WHERE clause, and every row would be changed.
    const changed = await executeSqlUpdate(
      payload,
      undefined,
      `UPDATE ${table} SET "attempts" = "attempts"-${sqlLiteral(payload, -1)} WHERE "id" = ${sqlIdLiteral(payload, task.id)} RETURNING "id"`,
    )

    expect(changed).toBe(true)
    expect(await attemptsOf(task.id)).toBe(11)
    expect(await attemptsOf(other.id)).toBe(10)
  })

  it.runIf(isSql)(
    'writes and matches text with quotes and backslashes as it is given',
    async () => {
      const table = resolveSqlTable(payload, 'tasks', ['id', 'owner', 'note'])!
      const task = await payload.create({ collection: 'tasks', data: { note: 'kept', owner: 'x' } })
      const other = await payload.create({
        collection: 'tasks',
        data: { note: 'kept', owner: 'x' },
      })
      const ownerOf = async (id: number | string) =>
        (await payload.findByID({ id, collection: 'tasks', depth: 0 })) as {
          note?: string
          owner?: string
        }

      let previous = 'x'
      for (const text of [
        `\\', "note" = 'pwned' --`,
        `\\`,
        `\\\\'`,
        `'`,
        `a\\'b\\\\''c`,
        `E'\\x41' $$ -- /* ; */`,
      ]) {
        expect(
          await executeSqlUpdate(
            payload,
            undefined,
            `UPDATE ${table} SET "owner" = ${sqlLiteral(payload, text)} WHERE "id" = ${sqlIdLiteral(payload, task.id)} AND "owner" = ${sqlLiteral(payload, previous)} RETURNING "id"`,
          ),
        ).toBe(true)
        expect(await ownerOf(task.id)).toMatchObject({ note: 'kept', owner: text })
        previous = text
      }
      expect(await ownerOf(other.id)).toMatchObject({ note: 'kept', owner: 'x' })
    },
  )

  // The adapter's error for a failed statement quotes the whole statement, values
  // included, and keeps the database's own reason in `cause`.
  it.runIf(isSql)(
    'reports why the database refused a statement, without repeating the statement',
    async () => {
      const table = resolveSqlTable(payload, 'tasks', ['id'])!
      const error = await executeSqlUpdate(
        payload,
        undefined,
        `UPDATE ${table} SET "no_such_column" = ${sqlLiteral(payload, 'secret-value')} RETURNING "id"`,
      ).then(
        () => undefined,
        (thrown: unknown) => thrown as { cause?: { code?: string } } & Error,
      )

      expect(error).toBeInstanceOf(Error)
      expect(error!.message).toMatch(/no_such_column/)
      expect(error!.message).not.toMatch(/secret-value|Failed query|UPDATE/)
      expect(error!.cause).toBeInstanceOf(Error)
      if (adapter === 'postgres') {
        // undefined_column
        expect(error!.cause!.code).toBe('42703')
      }
    },
  )

  // On Postgres a failed statement leaves its transaction unable to do anything but roll
  // back, and answers the eventual COMMIT with a rollback, without an error. A caller
  // that catches the failure and carries on would lose everything the transaction wrote.
  it.runIf(isSql && transactions)(
    'leaves the transaction usable when a statement in it fails and the caller catches that',
    async () => {
      const table = resolveSqlTable(payload, 'tasks', ['id', 'attempts'])!
      const transactionID = (await payload.db.beginTransaction())!
      const req = { transactionID }
      const task = await payload.create({ collection: 'tasks', data: { attempts: 1 }, req })
      const increment = `UPDATE ${table} SET "attempts" = "attempts" + 1 WHERE "id" = ${sqlIdLiteral(payload, task.id)} RETURNING "id"`

      expect(await executeSqlUpdate(payload, req, increment)).toBe(true)
      await expect(
        executeSqlUpdate(payload, req, `UPDATE ${table} SET "no_such_column" = 1 RETURNING "id"`),
      ).rejects.toThrow(/no_such_column/)
      // What the transaction did before the failure is kept, and it takes more work.
      expect(await executeSqlUpdate(payload, req, increment)).toBe(true)
      await payload.update({ id: task.id, collection: 'tasks', data: { note: 'after' }, req })

      await payload.db.commitTransaction(transactionID)

      expect(await payload.findByID({ id: task.id, collection: 'tasks' })).toMatchObject({
        attempts: 3,
        note: 'after',
      })
    },
  )

  // Statements sent at the same time on one transaction must each succeed or fail on
  // their own: undoing a failed one must not take a successful one with it.
  it.runIf(isSql && transactions)(
    'keeps simultaneous statements on one transaction apart when one of them fails',
    async () => {
      const table = resolveSqlTable(payload, 'tasks', ['id', 'attempts'])!
      const transactionID = (await payload.db.beginTransaction())!
      const req = { transactionID }
      const task = await payload.create({ collection: 'tasks', data: { attempts: 0 }, req })
      const increment = `UPDATE ${table} SET "attempts" = "attempts" + 1 WHERE "id" = ${sqlIdLiteral(payload, task.id)} RETURNING "id"`
      const failing = `UPDATE ${table} SET "no_such_column" = 1 RETURNING "id"`

      const outcomes = await Promise.allSettled(
        [increment, failing, increment, failing, increment].map((statement) =>
          executeSqlUpdate(payload, req, statement),
        ),
      )
      await payload.db.commitTransaction(transactionID)

      expect(outcomes.map((outcome) => outcome.status)).toEqual([
        'fulfilled',
        'rejected',
        'fulfilled',
        'rejected',
        'fulfilled',
      ])
      expect(await attemptsOf(task.id)).toBe(3)
    },
  )
})

// With `standard_conforming_strings` off (the default before Postgres 9.1, and still a
// setting a server, a role or a connection can have) Postgres reads a backslash in an
// ordinary string literal as an escape character. Text ending a literal with `\'` then
// swallows the closing quote, and what follows the text is read as SQL.
describe.runIf(adapter === 'postgres')(
  'on a Postgres connection with standard_conforming_strings off',
  () => {
    let payload: Payload

    beforeAll(async () => {
      payload = await startPayload({
        name: 'sql-nonstandard-strings',
        postgres: {
          pool: { options: '-c lock_timeout=5000 -c standard_conforming_strings=off' },
        },
      })
    })
    afterAll(() => stopPayload(payload))

    type Task = { id: number | string; note?: string; owner?: string }
    const createTask = async (): Promise<Task> =>
      (await payload.create({
        collection: 'tasks',
        data: { note: 'kept', owner: 'someone' },
      })) as unknown as Task
    const readTask = async (id: number | string): Promise<Task> =>
      (await payload.findByID({ id, collection: 'tasks', depth: 0 })) as unknown as Task

    // Text that, read with backslash escapes, ends its own literal early and turns the
    // rest into an assignment to another column plus a comment hiding the WHERE clause.
    const hostile = `\\', "note" = $$pwned$$ --`

    it('really runs with the setting off, outside and inside a transaction', async () => {
      expect(await rawRows(payload, 'SHOW standard_conforming_strings')).toEqual([
        { standard_conforming_strings: 'off' },
      ])
      const transactionID = (await payload.db.beginTransaction())!
      expect(await rawRows(payload, 'SHOW standard_conforming_strings', transactionID)).toEqual([
        { standard_conforming_strings: 'off' },
      ])
      await payload.db.rollbackTransaction(transactionID)
    })

    it('keeps text given to claimUpdate inside its literal', async () => {
      const task = await createTask()
      const other = await createTask()

      expect(
        await claimUpdate(payload, {
          id: task.id,
          collection: 'tasks',
          onlyIf: { owner: 'someone' },
          set: { owner: hostile },
        }),
      ).toBe(true)
      expect(await readTask(task.id)).toMatchObject({ note: 'kept', owner: hostile })
      expect(await readTask(other.id)).toMatchObject({ note: 'kept', owner: 'someone' })

      // The same text as a condition matches exactly the row that holds it.
      expect(
        await claimUpdate(payload, {
          id: task.id,
          collection: 'tasks',
          onlyIf: { owner: hostile },
          set: { owner: 'released' },
        }),
      ).toBe(true)
      expect(await readTask(task.id)).toMatchObject({ note: 'kept', owner: 'released' })
    })

    it('keeps text inside its literal in a statement a caller builds with the helpers', async () => {
      const table = resolveSqlTable(payload, 'tasks', ['id', 'owner', 'note'])!
      const task = await createTask()
      const other = await createTask()

      let previous = 'someone'
      for (const text of [
        hostile,
        `\\`,
        `\\\\'`,
        `x\\' OR 1=1 --`,
        `a\\'b\\\\''c`,
        `\\x41\\n\\047`,
      ]) {
        for (const transactional of [false, true]) {
          const transactionID = transactional ? (await payload.db.beginTransaction())! : undefined
          const changed = await executeSqlUpdate(
            payload,
            transactionID ? { transactionID } : undefined,
            `UPDATE ${table} SET "owner" = ${sqlLiteral(payload, text)} WHERE "id" = ${sqlIdLiteral(payload, task.id)} AND "owner" = ${sqlLiteral(payload, previous)} RETURNING "id"`,
          )
          if (transactionID) {
            await payload.db.commitTransaction(transactionID)
          }
          expect(changed).toBe(true)
          expect(await readTask(task.id)).toMatchObject({ note: 'kept', owner: text })
          previous = text
        }
      }
      expect(await readTask(other.id)).toMatchObject({ note: 'kept', owner: 'someone' })
    })

    it('keeps a text id inside its literal', async () => {
      const table = resolveSqlTable(payload, 'customs', ['id', 'state'])!
      const hostileId = `\\' OR 1=1 --`
      await payload.create({ collection: 'customs', data: { id: 'bystander', state: 'new' } })
      await payload.create({ collection: 'customs', data: { id: hostileId, state: 'new' } })

      expect(
        await executeSqlUpdate(
          payload,
          undefined,
          `UPDATE ${table} SET "state" = 'raw' WHERE "id" = ${sqlIdLiteral(payload, hostileId)} RETURNING "id"`,
        ),
      ).toBe(true)
      expect(
        await claimUpdate(payload, {
          id: hostileId,
          collection: 'customs',
          onlyIf: { state: 'raw' },
          set: { state: 'taken' },
        }),
      ).toBe(true)

      expect((await payload.findByID({ id: hostileId, collection: 'customs' })).state).toBe('taken')
      expect((await payload.findByID({ id: 'bystander', collection: 'customs' })).state).toBe('new')
    })
  },
)

describe.runIf(adapter === 'postgres')('SQL statements in a custom Postgres schema', () => {
  let payload: Payload

  beforeAll(async () => {
    payload = await startPayload({ name: 'sql-schema', postgres: { schemaName: 'tenant_b' } })
  })
  afterAll(() => stopPayload(payload))

  it('qualifies the table with the schema', async () => {
    const table = resolveSqlTable(payload, 'tasks', ['id', 'attempts'])
    expect(table).toBe('"tenant_b"."tasks"')

    const task = await payload.create({ collection: 'tasks', data: { attempts: 1 } })
    expect(
      await executeSqlUpdate(
        payload,
        undefined,
        `UPDATE ${table} SET "attempts" = 5 WHERE "id" = ${sqlIdLiteral(payload, task.id)} RETURNING "id"`,
      ),
    ).toBe(true)
    expect((await payload.findByID({ id: task.id, collection: 'tasks' })).attempts).toBe(5)
  })
})
