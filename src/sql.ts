import type { Payload } from 'payload'

import snakeCase from 'to-snake-case'

import type { TransactionCarrier } from './transaction.js'

import { adapterInternals } from './adapter.js'
import { getTransactionSession } from './transaction.js'

/**
 * Building blocks for one-statement conditional updates on Payload's Drizzle adapters
 * (Postgres, SQLite).
 *
 * Payload's Local API can only write absolute values, and its `where` updates read the
 * matching rows before writing them. "Change this row only if it still looks like that"
 * and "subtract n if at least n is left" therefore need a statement of their own, so that
 * the database applies it to one caller at a time. `claimUpdate` covers the equality case;
 * these pieces are exported for statements it cannot express, such as counters.
 *
 * The adapter's `execute` takes SQL text without parameters, so every value is inlined.
 * The `sql*` functions below are the only way a value should reach that text: each one
 * validates or escapes what it is given.
 */

/**
 * Converts a collection slug or field name to the table or column name Payload's Drizzle
 * adapters derive from it (`workflow-runs` and `workflowRuns` both become `workflow_runs`).
 * It is the same conversion Payload uses, so the result can be given to `resolveSqlTable`.
 */
export const toSnakeCase = (value: string): string => snakeCase(value)

/** Quotes a table or column name, so that reserved words and mixed case are taken literally. */
export const sqlIdentifier = (name: string): string => {
  if (name.includes('\0')) {
    throw new Error('Unexpected NUL character in an SQL identifier')
  }
  return `"${name.replace(/"/g, '""')}"`
}

/**
 * A document id as an SQL literal. Numeric ids are written as numbers; text ids (UUIDs,
 * custom ids) may only hold word characters and dashes, which rules out anything that
 * could end the literal.
 */
export const sqlIdLiteral = (id: number | string): string => {
  if (typeof id === 'number') {
    if (!Number.isFinite(id)) {
      throw new Error(`Expected a finite number as document id but got ${id}`)
    }
    return String(id)
  }
  if (typeof id !== 'string' || !/^[\w-]+$/.test(id)) {
    throw new Error(`Unexpected document id: ${String(id)}`)
  }
  return `'${id}'`
}

/** The values `sqlLiteral` can write. */
export type SqlValue = boolean | Date | null | number | string

/**
 * A value as an SQL literal that Postgres and SQLite both read the same way:
 * - `null` becomes `NULL` (compare with `IS NULL`, not `=`);
 * - booleans become `TRUE` / `FALSE`;
 * - numbers must be finite;
 * - dates become their ISO 8601 text, the form Payload stores in SQLite and one Postgres
 *   converts to a timestamp;
 * - text gets its single quotes doubled. Backslashes need no escaping: both databases
 *   take them literally in a standard string literal.
 */
export const sqlLiteral = (value: SqlValue): string => {
  if (value === null) {
    return 'NULL'
  }
  if (typeof value === 'boolean') {
    return value ? 'TRUE' : 'FALSE'
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Expected a finite number but got ${value}`)
    }
    return String(value)
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error('Expected a valid date')
    }
    return `'${value.toISOString()}'`
  }
  if (typeof value !== 'string') {
    throw new Error(`Cannot write a value of type ${typeof value} as an SQL literal`)
  }
  if (value.includes('\0')) {
    throw new Error('Unexpected NUL character in a text value')
  }
  return `'${value.replace(/'/g, "''")}'`
}

/**
 * Resolves the SQL table behind `defaultTableName` and checks that it has every column in
 * `columns`. Returns the table name, quoted and qualified with the Postgres schema when
 * the adapter uses one, ready to be put into a statement.
 *
 * `defaultTableName` is the name Payload derives when nothing is customised:
 * `toSnakeCase(slug)` for a collection, with `_<field>` appended for one of its array
 * fields (`products_variants`). A collection given a `dbName` is found under its default
 * name too.
 *
 * Returns `undefined` when the adapter is not a Drizzle adapter, or the table or one of
 * the columns is not there (a field with a different name, a localized field, which lives
 * in another table). The caller then has no atomic statement and must decide what to do
 * instead.
 */
export const resolveSqlTable = (
  payload: Payload,
  defaultTableName: string,
  columns: string[] = [],
): string | undefined => {
  const db = adapterInternals(payload)
  if (!db.drizzle || typeof db.execute !== 'function' || !db.tableNameMap || !db.tables) {
    return undefined
  }

  const tableName = db.tableNameMap.get(defaultTableName) ?? defaultTableName
  const table = db.tables[tableName]
  if (!table) {
    return undefined
  }

  const columnNames = new Set(
    Object.values(table)
      .map((column) => (column as { name?: unknown } | null)?.name)
      .filter((name): name is string => typeof name === 'string'),
  )
  if (!columns.every((column) => columnNames.has(column))) {
    return undefined
  }

  return db.schemaName
    ? `${sqlIdentifier(db.schemaName)}.${sqlIdentifier(tableName)}`
    : sqlIdentifier(tableName)
}

/**
 * Runs one `UPDATE … RETURNING` statement on a Drizzle adapter and tells whether it
 * changed a row. The statement must end in a `RETURNING` clause: the returned rows are
 * the only result both Postgres and SQLite report in the same shape.
 *
 * The statement runs in the transaction of `req` when it has an open one, so it sees that
 * transaction's writes, is rolled back with it, and does not wait on rows it has locked.
 * Without one it runs, and commits, on its own.
 *
 * Throws when the adapter is not a Drizzle adapter; check with `resolveSqlTable` first.
 */
export const executeSqlUpdate = async (
  payload: Payload,
  raw: string,
  req?: null | TransactionCarrier,
): Promise<boolean> => {
  const db = adapterInternals(payload)
  if (!db.drizzle || typeof db.execute !== 'function') {
    throw new Error(
      `Database adapter "${db.name ?? 'unknown'}" cannot run raw SQL: it is not one of Payload's Drizzle adapters`,
    )
  }

  const session = await getTransactionSession(payload, req)
  const result = (await db.execute({ db: session, drizzle: db.drizzle, raw })) as
    { rows?: unknown[] } | undefined

  return (result?.rows?.length ?? 0) > 0
}
