import type { Payload } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  executeSqlUpdate,
  resolveSqlTable,
  sqlIdentifier,
  sqlIdLiteral,
  sqlLiteral,
  toSnakeCase,
} from '../src/index.js'
import { testAdapterName } from '../src/testing/index.js'
import { startPayload, stopPayload, transactionModes } from './helpers/testPayload.js'

const adapter = testAdapterName()
const isSql = adapter !== 'mongodb'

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

  it('writes ids as literals and refuses anything that could end the literal', () => {
    expect(sqlIdLiteral(42)).toBe('42')
    expect(sqlIdLiteral('42')).toBe("'42'")
    expect(sqlIdLiteral('1b0c0e1e-0000-4000-8000-000000000000')).toBe(
      "'1b0c0e1e-0000-4000-8000-000000000000'",
    )
    expect(sqlIdLiteral('65f0c0ffee65f0c0ffee65f0')).toBe("'65f0c0ffee65f0c0ffee65f0'")
    expect(() => sqlIdLiteral("1' OR '1'='1")).toThrow(/Unexpected document id/)
    expect(() => sqlIdLiteral('')).toThrow(/Unexpected document id/)
    expect(() => sqlIdLiteral(Number.NaN)).toThrow(/finite number/)
    expect(() => sqlIdLiteral({} as never)).toThrow(/Unexpected document id/)
  })

  it('writes values as literals', () => {
    expect(sqlLiteral(null)).toBe('NULL')
    expect(sqlLiteral(true)).toBe('TRUE')
    expect(sqlLiteral(false)).toBe('FALSE')
    expect(sqlLiteral(-3.5)).toBe('-3.5')
    expect(sqlLiteral(new Date('2026-01-02T03:04:05.678Z'))).toBe("'2026-01-02T03:04:05.678Z'")
    expect(sqlLiteral("O'Brien")).toBe("'O''Brien'")
    expect(sqlLiteral('back\\slash')).toBe("'back\\slash'")
    expect(() => sqlLiteral(Number.POSITIVE_INFINITY)).toThrow(/finite number/)
    expect(() => sqlLiteral(new Date('nope'))).toThrow(/valid date/)
    expect(() => sqlLiteral('nul\0')).toThrow(/NUL/)
    expect(() => sqlLiteral(undefined as never)).toThrow(/Cannot write/)
    expect(() => sqlLiteral({} as never)).toThrow(/Cannot write/)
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
      executeSqlUpdate(payload, 'UPDATE "tasks" SET "attempts" = 1 RETURNING "id"'),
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
          `UPDATE ${table} SET ${sqlIdentifier('attempts')} = "attempts" - ${sqlLiteral(units)} WHERE "id" = ${sqlIdLiteral(task.id)} AND "attempts" >= ${sqlLiteral(units)} RETURNING "id"`,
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
      const increment = `UPDATE ${table} SET "attempts" = "attempts" + 1 WHERE "id" = ${sqlIdLiteral(task.id)} RETURNING "id"`

      expect(await executeSqlUpdate(payload, increment, req)).toBe(true)
      // On SQLite a statement outside the transaction would wait for the database's
      // single write lock, which the open transaction holds.
      if (adapter === 'postgres') {
        expect(await executeSqlUpdate(payload, increment)).toBe(false)
      }

      await payload.db.commitTransaction(transactionID)
      expect(await attemptsOf(task.id)).toBe(2)

      const rolledBackID = (await payload.db.beginTransaction())!
      expect(await executeSqlUpdate(payload, increment, { transactionID: rolledBackID })).toBe(true)
      await payload.db.rollbackTransaction(rolledBackID)
      expect(await attemptsOf(task.id)).toBe(2)
    },
  )
})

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
        `UPDATE ${table} SET "attempts" = 5 WHERE "id" = ${sqlIdLiteral(task.id)} RETURNING "id"`,
      ),
    ).toBe(true)
    expect((await payload.findByID({ id: task.id, collection: 'tasks' })).attempts).toBe(5)
  })
})
